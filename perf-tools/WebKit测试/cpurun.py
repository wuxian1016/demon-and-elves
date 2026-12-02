#!/usr/bin/env python3
# usage: cpurun.py <url> <out.json> [timeout]  -> runs wkrun, samples CPU time of the WebKit processes it spawns
import subprocess, sys, time, re, json, os, ctypes
_lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
class RU(ctypes.Structure):
    _fields_ = [('uuid', ctypes.c_uint8 * 16)] + [('f%d' % i, ctypes.c_uint64) for i in range(64)]
# rusage_info_v6: after the uuid, user_time is f0 ... energy_nj is field index 40, penergy_nj index 41 (see sys/resource.h)
NAMES = ['user_time','system_time','pkg_idle_wkups','interrupt_wkups','pageins','wired_size','resident_size','phys_footprint','proc_start_abstime','proc_exit_abstime','child_user_time','child_system_time','child_pkg_idle_wkups','child_interrupt_wkups','child_pageins','child_elapsed_abstime','diskio_bytesread','diskio_byteswritten','cpu_time_qos_default','cpu_time_qos_maintenance','cpu_time_qos_background','cpu_time_qos_utility','cpu_time_qos_legacy','cpu_time_qos_user_initiated','cpu_time_qos_user_interactive','billed_system_time','serviced_system_time','logical_writes','lifetime_max_phys_footprint','instructions','cycles','billed_energy','serviced_energy','interval_max_phys_footprint','runnable_time','flags','user_ptime','system_ptime','pinstructions','pcycles','energy_nj','penergy_nj','secure_time_in_system','secure_ptime_in_system','neural_footprint','lifetime_max_neural_footprint','interval_max_neural_footprint']
def rusage(pid):
    b = RU()
    if _lib.proc_pid_rusage(ctypes.c_int(pid), ctypes.c_int(6), ctypes.byref(b)) != 0: return None
    return {n: getattr(b, 'f%d' % i) for i, n in enumerate(NAMES)}
url, out = sys.argv[1], sys.argv[2]; timeout = sys.argv[3] if len(sys.argv) > 3 else '900'
def snap():
    o = subprocess.run(['ps', '-axo', 'pid=,time=,comm='], capture_output=True, text=True).stdout
    res = {}
    for line in o.splitlines():
        m = re.match(r'\s*(\d+)\s+(\S+)\s+(.*)$', line)
        if not m: continue
        pid, t, comm = int(m[1]), m[2], m[3]
        if 'com.apple.WebKit' not in comm and not comm.endswith('wkrun'): continue
        parts = t.split(':'); sec = 0.0
        for p in parts: sec = sec * 60 + float(p)
        ru = rusage(pid)
        res[pid] = (sec, comm, (ru['energy_nj'] if ru else 0), (ru['cycles'] if ru else 0), (ru['instructions'] if ru else 0))
    return res
before = set(snap())
here0 = os.path.dirname(os.path.abspath(__file__))
EN = os.path.join(here0, '..', 'energy', 'energy')
es = subprocess.Popen([EN], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) if os.path.exists(EN) else None
if es: es.stdout.readline()
gpu = {}; gpu_t = {}
def gpu_times():
    o = subprocess.run(['ioreg', '-r', '-c', 'AGXDeviceUserClient', '-w', '0'], capture_output=True, text=True).stdout
    res = {}; usage = None
    for line in o.splitlines():
        m = re.search(r'"AppUsage" = \((.*)\)', line)
        if m: usage = sum(int(x) for x in re.findall(r'"accumulatedGPUTime"=(\d+)', m[1]))
        m = re.search(r'"IOUserClientCreator" = "pid (\d+),', line)
        if m and usage is not None: res[int(m[1])] = res.get(int(m[1]), 0) + usage; usage = None
    return res
def energy_mark(name):
    gpu_t[name] = gpu_times()
    if not es: return
    es.stdin.write('\n'); es.stdin.flush()
    gpu[name] = json.loads(es.stdout.readline())
here = os.path.dirname(os.path.abspath(__file__))
p = subprocess.Popen([os.path.join(here, 'wkrun'), url, timeout, out], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
last = {}
import threading
lines = []
marks = {}
def reader():
    for l in p.stdout:
        l = l.rstrip(); lines.append(l)
        if l in ('MEASURE_START', 'MEASURE_END'):
            marks[l] = {pid: v for pid, v in snap().items() if pid not in before}; energy_mark(l)
th = threading.Thread(target=reader, daemon=True); th.start()
while p.poll() is None:
    for pid, v in snap().items():
        if pid not in before: last[pid] = v
    time.sleep(0.25)
th.join(timeout=2)
tot = {}
if 'MEASURE_START' in marks and 'MEASURE_END' in marks:
    a, b = marks['MEASURE_START'], marks['MEASURE_END']
    last = {pid: (b[pid][0] - a.get(pid, (0,))[0], b[pid][1], b[pid][2] - a.get(pid, (0, '', 0))[2]) for pid in b}
energy = {}
for pid, v in last.items():
    sec, comm = v[0], v[1]
    k = 'GPU' if 'GPU' in comm else 'WebContent' if 'WebContent' in comm else 'Networking' if 'Networking' in comm else 'UI' if comm.endswith('wkrun') else comm
    tot[k] = round(tot.get(k, 0) + sec, 2)
    energy[k] = round(energy.get(k, 0) + (v[2] / 1e9 if len(v) > 2 else 0), 2)
if es: es.stdin.close()
gpuJ = (gpu.get('MEASURE_END') or {}).get('ch', {}).get('GPU Energy', None)
ga, gb = gpu_t.get('MEASURE_START', {}), gpu_t.get('MEASURE_END', {})
mine = set(marks.get('MEASURE_END', {}))
gpu_ms = {pid: round((v - ga.get(pid, 0)) / 1e6, 1) for pid, v in gb.items() if pid in mine and v - ga.get(pid, 0) > 0}
print('GPU time ms (new processes):', gpu_ms)
print('energy J (per process CPU):', energy, 'GPU J (whole chip):', gpuJ, 'over', (gpu.get('MEASURE_END') or {}).get('secs'))
print('CPU seconds:', tot, '| lines:', [l for l in lines if l.startswith(('FAILED', 'ERROR', 'CERR'))][:5])
try:
    r = json.loads(open(out).read().strip().splitlines()[-1]); r['cpu'] = tot; r['gpuMs'] = round(sum(gpu_ms.values()), 1); r['energyJ'] = energy; r['gpuJ'] = gpuJ; r['gpuSecs'] = (gpu.get('MEASURE_END') or {}).get('secs')
    open(out, 'w').write(json.dumps(r) + '\n'); print('summary', r['summary']['tot'], 'frames', r['summary']['frames'])
except Exception as e: print('no result', e, lines[-5:])
