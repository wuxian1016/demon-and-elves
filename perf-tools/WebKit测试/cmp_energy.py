#!/usr/bin/env python3
# cmp_energy.py <noaccel> <secs> <reps> <clientA,clientB> scene=query ... : paced runs of two clients, energy and CPU per frame, A then B interleaved
import subprocess, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
na, secs, reps = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]); clients = sys.argv[4].split(',')
scenes = [a.split('=', 1) for a in sys.argv[5:]]
def run(client, q):
    out = '/tmp/ce_%s.json' % client
    p = subprocess.run(['python3', 'cpurun.py', 'http://127.0.0.1:8766/index.html?client=%s&allies=8&diff=crazy&immortal=1&det=1&tint=image&pace=1&flush=0&warm=3&skip=drawShareRescueOffer&secs=%d&%s' % (client, secs + 3, q), out, '900'], cwd=here, env=dict(os.environ, WK_NOACCEL=na), capture_output=True, text=True, timeout=1000)
    try: d = json.loads(open(out).read().strip().splitlines()[-1])
    except Exception as e: print('ERR', p.stdout[-300:]); return None
    fr = d['summary']['frames']; e = d['energyJ']; c = d['cpu']
    return {'gp': c.get('GPU', 0) / fr * 1000, 'web': c.get('WebContent', 0) / fr * 1000, 'jgp': e.get('GPU', 0) / fr * 1000, 'jweb': e.get('WebContent', 0) / fr * 1000, 'mean': d['summary']['tot']['mean'], 'p95': d['summary']['tot']['p95'], 'gpu': (d['gpuMs'] or 0) / fr * 1000}
for name, q in scenes:
    acc = {c: [] for c in clients}
    for r in range(reps):
        for c in clients:
            x = run(c, q)
            if x: acc[c].append(x)
    def m(c, k): return sum(x[k] for x in acc[c]) / max(1, len(acc[c]))
    for c in clients:
        print('%-12s %-5s GPUproc %.2f ms %.2f mJ | web %.2f ms %.2f mJ | total %.2f mJ/frame = %.0f mW | frame mean %.2f p95 %.2f ms' % (name, c, m(c, 'gp'), m(c, 'jgp'), m(c, 'web'), m(c, 'jweb'), m(c, 'jgp') + m(c, 'jweb'), (m(c, 'jgp') + m(c, 'jweb')) * 60, m(c, 'mean'), m(c, 'p95')), flush=True)
