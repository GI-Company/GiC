"""Run with psycopg 3 and PostgreSQL binaries on PATH. Creates a private local cluster."""
import os
import secrets
import socket
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import psycopg

SQL = Path(__file__).resolve().parents[1] / 'supabase/migrations'
CLAIM = "select * from public.consume_inference_quota_once(%s, 3, 3600, %s, %s)"


def exercise(connect):
    with connect() as db:
        db.execute('create role anon; create role authenticated; create role service_role')
        # Load the actual counter and grants, excluding unrelated administrative setup.
        base = (SQL / '20261002_inference_rate_limits.sql').read_text()
        db.execute(base.split('-- Supabase helper')[0])
        db.execute((SQL / '20261217093000_inference_quota_receipts.sql').read_text())
        for role in ('anon', 'authenticated'):
            db.execute(psycopg.sql.SQL('set role {}').format(psycopg.sql.Identifier(role)))
            try:
                db.execute(CLAIM, ('fixture-actor', 'chat', uuid4()))
            except psycopg.errors.InsufficientPrivilege:
                pass
            else:
                raise AssertionError('unexpected quota privilege')
            finally:
                db.execute('reset role')

        key = uuid4()
        gate = Barrier(12, timeout=10)

        def compete(_):
            with connect() as client:
                client.execute('set role service_role')
                gate.wait()
                return client.execute(CLAIM, ('fixture-actor', 'chat', key)).fetchone()

        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(compete, range(12)))
        assert sum(row[0] for row in results) == 1
        assert sum(row[3] and not row[0] for row in results) == 11
        print('12 concurrent claims, 1 authorization, 11 duplicates')

        def claim(actor='fixture-actor', operation='chat', request=key):
            return db.execute(CLAIM, (actor, operation, request)).fetchone()

        assert claim(operation='artifact')[:2] == (True, 1)
        assert claim(actor='other-actor')[:2] == (True, 2)
        lost = uuid4()
        claim(request=lost)  # Commit and discard the response.
        assert claim(request=lost)[::3] == (False, True)
        assert db.execute("select request_count from public.inference_rate_limits where actor_key='fixture-actor'").fetchone() == (3,)
        assert claim(request=uuid4())[::3] == (False, False)
        assert db.execute("select count(*) from public.inference_quota_receipts where actor_key='fixture-actor'").fetchone() == (3,)
        print('actor and operation isolation, lost response, real denial and bounded receipts passed')

        with db.transaction(force_rollback=True):
            assert claim(actor='rollback-actor')[0]
        assert claim(actor='rollback-actor')[:2] == (True, 2)
        db.execute("update public.inference_quota_receipts set expires_at=now() - interval '1 second'")
        db.execute("update public.inference_rate_limits set window_started_at=now() - interval '2 hours'")
        assert claim()[:2] == (True, 2)
        assert db.execute("select count(*) from public.inference_quota_receipts where actor_key='fixture-actor'").fetchone() == (1,)
        assert db.execute("select remaining from public.consume_inference_quota('fixture-actor',3,3600)").fetchone() == (1,)
        print('rollback, expiry, cleanup, legacy counter and role checks passed')


def main():
    with tempfile.TemporaryDirectory() as folder:
        data = os.path.join(folder, 'data')
        password = secrets.token_urlsafe(32)
        pwfile = Path(folder, 'initial')
        pwfile.write_text(password)
        subprocess.run(['initdb', '-D', data, '-U', 'postgres', '-A', 'scram-sha-256',
                        '--pwfile', str(pwfile), '--locale=C'], stdout=subprocess.DEVNULL, check=True)
        pwfile.unlink()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]

        def connect():
            return psycopg.connect(host='127.0.0.1', port=port, dbname='postgres', user='postgres',
                                   password=password, autocommit=True, connect_timeout=3)

        server = subprocess.Popen(['postgres', '-D', data, '-h', '127.0.0.1', '-k', '', '-p', str(port)])
        try:
            for _ in range(200):
                if server.poll() is not None:
                    raise RuntimeError('test cluster exited')
                try:
                    with connect():
                        break
                except psycopg.OperationalError:
                    time.sleep(.05)
            else:
                raise TimeoutError('local postgres startup')
            exercise(connect)
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == '__main__':
    main()
