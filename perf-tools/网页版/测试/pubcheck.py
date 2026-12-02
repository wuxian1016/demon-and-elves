import sys, os, hashlib, urllib.request, concurrent.futures as cf
base, root = sys.argv[1], sys.argv[2]
files = [os.path.relpath(os.path.join(d, f), root) for d, _, fs in os.walk(root) for f in fs]
def one(f):
    for k in range(3):
        try:
            b = urllib.request.urlopen(urllib.request.Request(base + f, headers={'Cache-Control': 'no-cache'}), timeout=120).read(); break
        except Exception as e: b = None; err = e
    return f, b is not None and hashlib.sha256(b).digest() == hashlib.sha256(open(os.path.join(root, f), 'rb').read()).digest(), len(b or b'')
with cf.ThreadPoolExecutor(6) as ex: res = list(ex.map(one, files))
bad = [r[0] for r in res if not r[1]]
print('公开网址核对：%d 个文件，%.1f MB，不一致 %d' % (len(res), sum(r[2] for r in res) / 1e6, len(bad)), bad)
