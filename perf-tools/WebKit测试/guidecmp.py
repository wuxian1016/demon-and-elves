#!/usr/bin/env python3
# guidecmp.py <A> <B> : runs with the guides on (no AI team mates), CPU canvas, pixel hashes and state must agree
import subprocess, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
A, B = sys.argv[1], sys.argv[2]
runs = [
 ('guide prep+hunt seed150', 'secs=150&ff=0&warm=0&pixhash=20&allies=0&seed=150'),
 ('guide prep+hunt seed7 menus', 'secs=100&ff=0&warm=0&pixhash=20&allies=0&seed=7&menus=1'),
 ('guide easy seed42', 'secs=100&ff=0&warm=0&pixhash=20&allies=0&seed=42&diff=easy'),
 ('guide normal seed9', 'secs=100&ff=0&warm=0&pixhash=20&allies=0&seed=9&diff=normal'),
 ('guide busycam seed3', 'secs=60&ff=0&warm=0&pixhash=20&allies=0&seed=3&cam=busy'),
 ('guide mid seed5', 'secs=80&ff=200&warm=0&pixhash=20&allies=0&seed=5'),
 ('guide late seed11', 'secs=60&ff=500&warm=0&pixhash=20&allies=0&seed=11'),
 ('8 allies danger vignette seed2', 'secs=90&ff=50&warm=0&pixhash=20&allies=8&seed=2'),
]
only = sys.argv[3].split(',') if len(sys.argv) > 3 else None
def run(client, q):
    out = '/tmp/gc_%s.json' % client
    p = subprocess.run(['python3', 'cpurun.py', 'http://127.0.0.1:8766/index.html?client=%s&immortal=1&det=1&tint=image&%s' % (client, q), out, '1500'], cwd=here, env=dict(os.environ, WK_NOACCEL='1'), capture_output=True, text=True, timeout=1600)
    try: return json.loads(open(out).read().strip().splitlines()[-1])
    except Exception as e: print('ERR', p.stdout[-500:]); return None
for i, (name, q) in enumerate(runs):
    if only and str(i) not in only: continue
    a, b = run(A, q), run(B, q)
    if not a or not b: print(name, 'failed', flush=True); continue
    ha, hb = a['hashes'], b['hashes']
    bad = [i for i, (x, y) in enumerate(zip(ha, hb)) if x != y]
    r = (b['summary'].get('redraw') or {}); d = r.get('stats') or {}
    print('%-30s hashes %d/%d different %d %s | state same %s | mean ms %.2f -> %.2f | %s rec %s part %s skip %s full %s %s' % (name, len(ha), len(hb), len(bad), bad[:5], a['summary']['digest'] == b['summary']['digest'], a['summary']['tot']['mean'], b['summary']['tot']['mean'], r.get('state'), d.get('recorded'), d.get('partial'), d.get('skipped'), d.get('full'), d.get('reasons')), flush=True)
