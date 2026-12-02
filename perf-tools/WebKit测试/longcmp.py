#!/usr/bin/env python3
# longcmp.py : long deterministic runs of T1 and the new client on the CPU canvas (several seeds, difficulties, menus, moving camera), pixel hashes must agree
import subprocess, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
A, B = sys.argv[1], sys.argv[2]
runs = [
 ('prep+hunt seed150 menus', 'secs=120&ff=0&warm=0&pixhash=30&menus=1'),
 ('prep+hunt seed7', 'secs=120&ff=0&warm=0&pixhash=30&seed=7'),
 ('late seed42 busycam menus', 'secs=60&ff=600&warm=0&pixhash=20&seed=42&menus=1&cam=busy'),
 ('late seed9 static', 'secs=60&ff=600&warm=0&pixhash=20&seed=9'),
 ('wave10 seed99', 'secs=60&ff=480&warm=0&pixhash=20&seed=99&menus=1'),
 ('normal difficulty', 'secs=60&ff=120&warm=0&pixhash=20&diff=normal'),
 ('allies0', 'secs=60&ff=300&warm=0&pixhash=20&allies=0'),
 ('mid busycam', 'secs=60&ff=300&warm=0&pixhash=20&cam=busy'),
]
def run(client, q):
    out = '/tmp/lc_%s.json' % client
    diff = '' if 'diff=' in q else '&diff=crazy'; al = '' if 'allies=' in q else '&allies=8'
    p = subprocess.run(['python3', 'cpurun.py', 'http://127.0.0.1:8766/index.html?client=%s%s%s&immortal=1&det=1&tint=image&%s' % (client, diff, al, q), out, '1500'], cwd=here, env=dict(os.environ, WK_NOACCEL='1'), capture_output=True, text=True, timeout=1600)
    try: return json.loads(open(out).read().strip().splitlines()[-1])
    except Exception as e: print('ERR', p.stdout[-300:]); return None
for name, q in runs:
    a, b = run(A, q), run(B, q)
    if not a or not b: print(name, 'failed'); continue
    ha, hb = a['hashes'], b['hashes']
    bad = [i for i, (x, y) in enumerate(zip(ha, hb)) if x != y]
    r = (b['summary'].get('redraw') or {}); d = r.get('stats') or {}
    print('%-28s hashes %d different %d %s | state same %s | mean ms %.2f -> %.2f | %s rec %s part %s skip %s full %s %s' % (name, len(ha), len(bad), bad[:5], a['summary']['digest'] == b['summary']['digest'], a['summary']['tot']['mean'], b['summary']['tot']['mean'], r.get('state'), d.get('recorded'), d.get('partial'), d.get('skipped'), d.get('full'), d.get('reasons')), flush=True)
