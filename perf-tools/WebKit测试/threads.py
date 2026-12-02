import subprocess, os, time, re, sys
# per-thread CPU of the WebKit processes while a paced scene runs: threads.py <noaccel> <extra>
E = os.path.dirname(os.path.abspath(__file__)); na = sys.argv[1]; client = sys.argv[2]; extra = sys.argv[3] if len(sys.argv) > 3 else ''
def pids():
    o = subprocess.run(['ps', '-axo', 'pid=,comm='], capture_output=True, text=True).stdout
    return {int(l.split()[0]): l.split(None, 1)[1] for l in o.splitlines() if 'com.apple.WebKit' in l}
b = set(pids())
p = subprocess.Popen(['./wkrun', 'http://127.0.0.1:8766/index.html?client=%s&allies=8&diff=crazy&immortal=1&det=1&tint=image&pace=1&flush=0&warm=3&skip=drawShareRescueOffer&secs=40&ff=600' % client + extra, '300', '/tmp/thr.json'], cwd=E, env=dict(os.environ, WK_NOACCEL=na), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
for line in p.stdout:
    if 'MEASURE_START' in line: break
time.sleep(3)
new = {k: v for k, v in pids().items() if k not in b}
def threads(pid):
    o = subprocess.run(['ps', '-M', '-p', str(pid)], capture_output=True, text=True).stdout.splitlines()
    res = []
    for i, l in enumerate(o[1:]):
        c = l.split()
        # columns: USER PID TT %CPU STAT PRI STIME UTIME COMMAND  (thread rows omit USER/PID)
        m = re.findall(r'(\d+:\d+\.\d+)', l)
        if len(m) >= 2:
            f = lambda s: (lambda a: int(a[0]) * 60 + float(a[1]))(s.split(':'))
            res.append(f(m[0]) + f(m[1]))
        else: res.append(None)
    return res
a = {k: threads(k) for k in new}; t0 = time.time(); time.sleep(10); c = {k: threads(k) for k in new}; dt = time.time() - t0
for k in new:
    d = [(round((y - x) / dt * 1000 / 60, 2)) if x is not None and y is not None else None for x, y in zip(a[k], c[k])]
    print(new[k][-30:], 'per-thread ms CPU per frame:', [x for x in d if x and x > 0.01], 'sum', round(sum(x for x in d if x), 2))
p.kill(); p.wait()
