"""Run with psycopg 3 and PostgreSQL binaries on PATH. Creates a private local cluster."""
import argparse
import http.client
import json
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


def check_rest(db):
    """Exercise the named RPC through a loopback-only PostgREST process."""
    import jwt

    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    secret = secrets.token_hex(32)
    env = {
        'PATH': os.environ['PATH'],
        'PGRST_DB_URI': f'postgresql://postgres:{db.info.password}@127.0.0.1:{db.info.port}/postgres',
        'PGRST_DB_ANON_ROLE': 'anon',
        'PGRST_JWT_SECRET': secret,
        'PGRST_SERVER_HOST': '127.0.0.1',
        'PGRST_SERVER_PORT': str(port),
    }
    payload = dict(p_actor_key='rest-fixture', p_limit=1, p_window_seconds=3600,
                   p_operation='intent', p_request_id=str(uuid4()))

    def call(role, path='/rpc/consume_inference_quota_once'):
        headers = {'Content-Type': 'application/json'}
        if role:
            token = jwt.encode({'role': role, 'exp': int(time.time()) + 60}, secret, algorithm='HS256')
            headers['Authorization'] = 'Bearer ' + token
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
        try:
            if path.startswith('/rpc/'):
                conn.request('POST', path, json.dumps(payload), headers)
            else:
                conn.request('GET', path, headers=headers)
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    server = subprocess.Popen(['postgrest'], env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if server.poll() is not None:
                raise RuntimeError('PostgREST exited')
            try:
                if call(None, '/')[0] == 200:
                    break
            except OSError:
                pass
            time.sleep(.1)
        else:
            raise TimeoutError('PostgREST startup')
        for role in (None, 'authenticated'):
            assert call(role)[0] in (401, 403)
        for role in (None, 'authenticated', 'service_role'):
            assert call(role, '/inference_quota_receipts')[0] in (401, 403, 404)
        status, rows = call('service_role')
        assert status == 200 and len(rows) == 1
        assert rows[0]['allowed'] is True and rows[0]['duplicate'] is False
        assert rows[0]['remaining'] == 0 and rows[0]['reset_at']
        status, rows = call('service_role')
        assert status == 200 and rows[0]['duplicate'] is True and rows[0]['allowed'] is False
        payload['p_request_id'] = str(uuid4())
        status, rows = call('service_role')
        assert status == 200 and rows[0]['duplicate'] is False and rows[0]['allowed'] is False
        print('PostgREST role restrictions, first use, replay and exhaustion passed')
    finally:
        server.terminate()
        server.wait(timeout=10)


def exercise(connect, postgrest):
    with connect() as db:
        db.execute('create role anon; create role authenticated; create role service_role')
        # Load the actual counter and grants, excluding unrelated administrative setup.
        base = (SQL / '20261002_inference_rate_limits.sql').read_text()
        db.execute(base.split('-- Supabase helper')[0])
        db.execute((SQL / '20261217093000_inference_quota_receipts.sql').read_text())
        for role in ('anon', 'authenticated'):
            db.execute("select set_config('role', %s, false)", (role,))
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
        reset_at = next(row[2] for row in results if row[0])
        assert reset_at is not None
        assert results.count((False, None, reset_at, True)) == 11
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
        # Expiring receipts must not depend on an inactive actor returning.
        db.execute("""insert into public.inference_quota_receipts
                      select 'other-actor', 'chat', gen_random_uuid(), now() - interval '1 day'
                      from generate_series(1, 12)""")

        def expired():
            return db.execute("""select count(*) from public.inference_quota_receipts
                                 where expires_at <= now()""").fetchone()[0]

        assert expired() == 12
        db.execute("set lock_timeout = '2s'")
        with connect() as locker, locker.transaction():
            locker.execute("""select request_id from public.inference_quota_receipts
                              where actor_key='other-actor' limit 1 for update""")
            assert claim(actor='active-actor')[0]
            assert expired() == 4
            assert claim(actor='active-actor')[3]
            assert expired() == 4
            assert claim(actor='another-active')[0]
            assert expired() == 1
        assert claim(actor='active-actor', request=uuid4())[0]
        assert expired() == 0
        assert claim()[3]
        print('bounded inactive cleanup and active replay protection passed')
        print('rollback, expiry, cleanup, legacy counter and role checks passed')

        if postgrest:
            check_rest(db)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--postgrest', action='store_true', help='also requires PostgREST on PATH and PyJWT')
    args = parser.parse_args()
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
            exercise(connect, args.postgrest)
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == '__main__':
    main()
