#!/usr/bin/env python3
# raster.py <noaccel> <reps> <clientA,clientB> scene=query... : unpaced runs; per-frame time of the drawing work itself (presentation almost excluded), interleaved A/B
import subprocess, json, os, sys
E = os.path.dirname(os.path.abspath(__file__)); na = sys.argv[1]; reps = int(sys.argv[2]); clients = sys.argv[3].split(',')
def run(c, q):
    out = '/tmp/rs_%s.json' % c
    p = subprocess.run(['python3', 'cpurun.py', 'http://127.0.0.1:8766/index.html?client=%s&allies=8&diff=crazy&immortal=1&det=1&tint=image&skip=drawShareRescueOffer&warm=3&%s' % (c, q), out, '900'], cwd=E, env=dict(os.environ, WK_NOACCEL=na), capture_output=True, text=True, timeout=1000)
    d = json.loads(open(out).read().strip().splitlines()[-1]); fr = d['summary']['frames']
    return {'gp': d['cpu'].get('GPU', 0) / fr * 1000, 'web': d['cpu'].get('WebContent', 0) / fr * 1000, 'mean': d['summary']['tot']['mean'], 'p95': d['summary']['tot']['p95'], 'js': d['summary']['js']['mean']}
for a in sys.argv[4:]:
    name, q = a.split('=', 1); acc = {c: [] for c in clients}
    for r in range(reps):
        for c in clients: acc[c].append(run(c, q))
    m = lambda c, k: sum(x[k] for x in acc[c]) / reps
    print('%-11s ' % name + ' | '.join('%s: frame %.2f ms (p95 %.2f), GPU-process %.2f ms, web-process %.2f ms, js %.2f' % (c, m(c, 'mean'), m(c, 'p95'), m(c, 'gp'), m(c, 'web'), m(c, 'js')) for c in clients) + ' | GPU-process %.0f%%' % ((m(clients[1], 'gp') / m(clients[0], 'gp') - 1) * 100), flush=True)
