#!/usr/bin/env python3
# cmpclients.py <noaccel list> <client A> <client B> [scene list] [extra query]: same scenario in two clients, compare per-frame pixel hashes and the state digest
import subprocess, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
SC = {
 'late-static': 'secs=20&ff=600&warm=0&pixhash=20',
 'late-busycam': 'secs=20&ff=600&warm=0&pixhash=20&cam=busy',
 'late-menus': 'secs=30&ff=600&warm=0&pixhash=15&menus=1',
 'prep': 'secs=40&warm=0&pixhash=20',
 'prep-menus': 'secs=40&warm=0&pixhash=15&menus=1',
 'early-hunt': 'secs=30&ff=70&warm=0&pixhash=20',
 'mid': 'secs=20&ff=300&warm=0&pixhash=20',
 'wave10': 'secs=20&ff=480&warm=0&pixhash=20&cam=busy',
}
nas, A, B = sys.argv[1].split(','), sys.argv[2], sys.argv[3]
only = sys.argv[4].split(',') if len(sys.argv) > 4 and sys.argv[4] else list(SC)
extra = sys.argv[5] if len(sys.argv) > 5 else ''
def run(na, client, q):
    out = '/tmp/cc_%s.json' % client
    p = subprocess.run(['python3', 'cpurun.py', 'http://127.0.0.1:8766/index.html?client=%s&allies=8&diff=crazy&immortal=1&det=1&tint=image&%s%s' % (client, q, extra), out, '1200'], cwd=here, env=dict(os.environ, WK_NOACCEL=na), capture_output=True, text=True, timeout=1300)
    try: return json.loads(open(out).read().strip().splitlines()[-1])
    except Exception as e: print('ERR', p.stdout[-400:], p.stderr[-200:]); return None
for na in nas:
    for name in only:
        a, b = run(na, A, SC[name]), run(na, B, SC[name])
        if not a or not b: continue
        ha, hb = a['hashes'], b['hashes']
        bad = [i for i, (x, y) in enumerate(zip(ha, hb)) if x != y]
        rb = b['summary'].get('redraw'); d = (rb or {}).get('stats') or {}
        print('%s %-13s hashes %d different %d %s | state same %s | mean ms %.2f -> %.2f | %s rec %s part %s skip %s full %s %s' % ('CPU' if na == '1' else 'GPU', name, len(ha), len(bad), bad[:6], a['summary']['digest'] == b['summary']['digest'], a['summary']['tot']['mean'], b['summary']['tot']['mean'], (rb or {}).get('state'), d.get('recorded'), d.get('partial'), d.get('skipped'), d.get('full'), d.get('reasons')), flush=True)
