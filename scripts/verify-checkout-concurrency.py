"""Run with psycopg 3 and PostgreSQL binaries on PATH. Add --postgrest with PostgREST 16 and PyJWT for local HTTP checks."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import argparse
from http.client import HTTPConnection
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time
from threading import Barrier
from uuid import uuid4

import psycopg

SQL = Path(__file__).resolve().parents[1] / 'supabase/migrations/20261227003000_loosemouth_checkout_slots.sql'
RESERVE = 'select public.reserve_loosemouth_checkout(%s, %s, %s, %s)'
BIND = """update public.loosemouth_checkout_slots set session_id = %s
          where user_id = %s and attempt = %s and session_id is null returning session_id"""
WORKERS = 12


def race(connect, statement, params):
    gate = Barrier(WORKERS, timeout=15)

    def compete(index):
        with connect() as client:
            client.execute('set role service_role')
            gate.wait()
            return client.info.backend_pid, client.execute(statement, params(index)).fetchone()

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        results = list(pool.map(compete, range(WORKERS)))
    assert len({pid for pid, _ in results}) == WORKERS
    return [row for _, row in results]


def exercise(connect):
    user = uuid4()
    with connect() as db:
        db.execute("""
            create role anon;
            create role authenticated;
            create role service_role bypassrls;
            create schema auth;
            create table auth.users(id uuid primary key);
            create table public.loosemouth_billing_entitlements(
              user_id uuid primary key, stripe_customer_id text, stripe_subscription_id text,
              trial_started_at timestamptz, subscription_status text
            );
            grant select on public.loosemouth_billing_entitlements to service_role;
        """)
        db.execute('insert into auth.users values (%s)', (user,))
        db.execute(SQL.read_text())

        def reserve(previous=None, subscription=None):
            rows = race(connect, RESERVE, lambda i: (
                user, 'paid' if i % 2 else 'enhanced', previous, subscription))
            slot = rows[0][0]
            assert all(row[0] == slot for row in rows)
            return slot

        def bind(attempt):
            rows = race(connect, BIND, lambda i: (f'cs_test_{i}', user, attempt))
            winners = [row[0] for row in rows if row]
            assert len(winners) == 1
            return winners[0]

        first = reserve()
        assert first['session'] is None and first['tier'] in ('paid', 'enhanced')
        session = bind(first['attempt'])
        assert reserve() == {**first, 'session': session}
        print('12 independent backends, one cross-plan reservation, one successful bind')

        # The caller previously verified expiration at Stripe.
        replacement = reserve(session)
        assert replacement['session'] is None and replacement['attempt'] != first['attempt']
        assert db.execute(BIND, ('cs_stale', user, first['attempt'])).fetchone() is None
        current = bind(replacement['attempt'])
        assert reserve(current, 'sub_test')['session'] == current
        db.execute("""insert into public.loosemouth_billing_entitlements
                      values (%s, 'cus_test', 'sub_test', now(), 'active')""", (user,))
        assert reserve(current, 'sub_test') == {'state': 'subscribed'}
        db.execute("update public.loosemouth_billing_entitlements set subscription_status='canceled'")
        assert reserve(current, 'sub_other')['session'] == current
        reopened = reserve(current, 'sub_test')
        assert reopened['session'] is None and reopened['attempt'] != replacement['attempt']
        assert reopened['history'][0]['trial_started_at'] is not None
        print('expiry, stale bind, delayed activation and matching cancellation passed')


def check_api(connect, port):
    import jwt

    secret = secrets.token_urlsafe(48)
    password = secrets.token_urlsafe(32)
    user = str(uuid4())
    with connect() as db:
        db.execute('insert into auth.users values (%s)', (user,))
        db.execute(psycopg.sql.SQL("create role authenticator login noinherit password {}")
                   .format(psycopg.sql.Literal(password)))
        db.execute('grant anon, authenticated, service_role to authenticator')

    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        http_port = sock.getsockname()[1]

    def request(method, path, role, body):
        headers = {'Content-Type': 'application/json', 'Prefer': 'return=representation'}
        if role != 'anon':
            token = jwt.encode({'role': role, 'sub': user, 'exp': int(time.time()) + 60},
                               secret, algorithm='HS256')
            headers['Authorization'] = 'Bearer ' + token
        client = HTTPConnection('127.0.0.1', http_port, timeout=5)
        try:
            client.request(method, path, json.dumps(body), headers)
            response = client.getresponse()
            return response.status, json.loads(response.read())
        finally:
            client.close()

    env = {
        'PATH': os.environ['PATH'],
        'PGRST_DB_URI': f'postgres://authenticator:{password}@127.0.0.1:{port}/postgres',
        'PGRST_DB_ANON_ROLE': 'anon', 'PGRST_JWT_SECRET': secret,
        'PGRST_SERVER_HOST': '127.0.0.1', 'PGRST_SERVER_PORT': str(http_port),
        'PGRST_LOG_LEVEL': 'crit',
    }
    api = subprocess.Popen(['postgrest'], env=env)
    try:
        rpc = '/rpc/reserve_loosemouth_checkout'
        claim = dict(p_user=user, p_tier='paid', p_previous=None, p_subscription=None)
        for _ in range(200):
            if api.poll() is not None:
                raise RuntimeError('local PostgREST exited')
            try:
                status, slot = request('POST', rpc, 'service_role', claim)
                if status != 503:
                    break
            except ConnectionRefusedError:
                pass
            time.sleep(.05)
        else:
            raise TimeoutError('local PostgREST startup')
        assert status == 200 and slot['state'] == 'reserved' and slot['tier'] == 'paid'
        assert slot['session'] is None and slot['history'] == []
        path = (f"/loosemouth_checkout_slots?user_id=eq.{user}&attempt=eq.{slot['attempt']}"
                "&session_id=is.null&select=session_id")
        binding = {'session_id': 'cs_test_first'}
        for role, denied in [('anon', 401), ('authenticated', 403)]:
            for method, endpoint, payload in [('POST', rpc, claim), ('PATCH', path, binding)]:
                status, error = request(method, endpoint, role, payload)
                assert status == denied and error['code'] == '42501', (role, method, status)
        assert request('PATCH', path, 'service_role', binding) == (200, [binding])
        assert request('PATCH', path, 'service_role', {'session_id': 'cs_test_late'}) == (200, [])
        assert request('POST', rpc, 'service_role', {**claim, 'p_tier': 'enhanced'}) == (
            200, {**slot, 'session': binding['session_id']})
        print('PostgREST role restrictions, conditional bind and cross-plan replay passed')
    finally:
        api.terminate()
        api.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--postgrest', action='store_true')
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Run without Python optimization so assertions are enabled")
    with tempfile.TemporaryDirectory() as folder:
        data = os.path.join(folder, 'data')
        password = secrets.token_urlsafe(32)
        pwfile = Path(folder, 'initial')
        pwfile.write_text(password)
        subprocess.run(['initdb', '-D', data, '-U', 'postgres', '-A', 'scram-sha-256',
                        '--pwfile', str(pwfile), '--locale=C', '--encoding=UTF8'], stdout=subprocess.DEVNULL, check=True)
        pwfile.unlink()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]

        def connect():
            return psycopg.connect(host='127.0.0.1', hostaddr='127.0.0.1', port=port, dbname='postgres', user='postgres',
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
            if args.postgrest:
                check_api(connect, port)
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == '__main__':
    main()
