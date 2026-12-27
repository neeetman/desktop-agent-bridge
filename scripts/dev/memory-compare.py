"""Isolated Windows memory comparison. Use only trusted source snapshots."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import statistics
import subprocess
import tempfile
import time
import uuid

import psutil

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
metrics = runpy.run_path(str(HERE / 'shared-runtime/lab-benchmark.py'))['metrics']
NODE = shutil.which('node')
BOUNDARIES = ('started', 'cursors', 'receipts', 'additions', 'deletions', 'checkpointed', 'stopped')


def fixture(folder, kind):
    (folder / 'fixture.json').write_text('{"token":"offline-fixture"}', encoding='utf8')
    if kind not in ('router', 'persistence'):
        # Align UTF-8 at chunk boundaries for byte-identical baseline comparisons.
        prefix = b'{"result":{"messages":[{"text":"'
        suffix = b'"}]}}' + b'\n'
        # Pure ASCII makes the first byte past 8 MiB exceed the UTF-16 limit too.
        large = kind == 'relay-large'
        count = (9 * 1024 if large else int(kind)) // 64
        sample = b'' if large else ('sample data 示例 1234567 ' * 2300).encode()
        chunks = []
        for i in range(count):
            chunk = (prefix if i == 0 else b'') + sample
            end = suffix if i == count - 1 else b''
            chunks.append(chunk.ljust(65536 - len(end), b'x') + end)
        (folder / 'wire.bin').write_bytes(b''.join(chunks))
        return
    directory = folder / 'router'
    directory.mkdir()
    state = dict(version=1, token='offline-fixture', messages={}, jobs={}, decisions={}, keys={})
    if kind == 'persistence':
        # Keep about 219 kB of non-table state on both sides. The delta writer
        # must save this too, even on a cursor-only update.
        state['decisions'] = {f'd{i}': dict(id=f'd{i}', status='cancelled', question='fixture '*246)
                              for i in range(49)}
        state['relay'] = dict(responses={f'r{i}':dict(response='offline '*140, until=0) for i in range(100)})
        state['health'] = {app: dict(status='healthy', detail='fixture '*115)
                           for app in ('codex', 'claude', 'deepseek', 'antigravity')}
    body = 'synthetic record with 中文和表情 🌱 ' * 35
    for i in range(2628):
        mid = 'm' + str(i)
        record = dict(id=mid, callerId=str(i), kind='message', status='completed',
                      createdAt='2020-01-02T00:00:00Z' if i < 2091 else '2099-01-01T00:00:00Z',
                      to=dict(app='claude', threadId='test-target'), text=body + 'a'*(394 if kind=='persistence' else 443),
                      consumption=dict(status='unconfirmed'), protocolVersion=2)
        record['from'] = dict(app='codex', threadId='test-origin')
        state['messages'][mid] = record
        state['jobs'][mid] = dict(id=mid, status='completed', prompt=body[:930])
        state['keys']['codex:test-origin:'+str(i)] = dict(id=mid, fingerprint=body[:1010])
    for i in range(650):
        state['keys']['old:'+str(i)] = dict(id='old'+str(i), fingerprintSha256='b'*64, deletedAt='2020-01-01')
    (directory / 'state.json').write_bytes(json.dumps(state, ensure_ascii=False, separators=(',', ':')).encode())


def write_totals(counts):
    # Windows process transfer counters include all process I/O. They are not
    # an estimate from file lengths or a measurement of physical disk traffic.
    def delta(end, begin):
        return counts[end] - counts[begin]

    sizes = dict(startup=delta('started', 'ready'), checkpoint=delta('checkpointed', 'deletions'),
                 daily=delta('deletions', 'started'), dailyWithCheckpoint=delta('checkpointed', 'started'),
                 shutdown=delta('stopped', 'checkpointed'), total=delta('stopped', 'ready'))
    for begin, end in zip(BOUNDARIES[:4], BOUNDARIES[1:5]):
        sizes[end] = delta(end, begin)
    if min(sizes.values()) < 0 or not sizes['daily']:
        raise RuntimeError('Process write counters unavailable or inconsistent')
    return sizes


def trial(kind, variant, baseline):
    with tempfile.TemporaryDirectory(prefix='dab-memory-') as temp:
        folder = Path(temp)
        fixture(folder, kind)
        args = [NODE, str(HERE/'memory-worker.mjs'), kind]
        if variant == 'before':
            args.append(str(baseline))
        env = {k: os.environ[k] for k in ('SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec') if k in os.environ}
        env.update(USERPROFILE=temp, APPDATA=temp, LOCALAPPDATA=temp, HOME=temp, TEMP=temp, TMP=temp)
        proc = psutil.Popen(args, cwd=temp, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        samples = []
        stages = list(BOUNDARIES) if kind == 'persistence' else []
        counts, marks = {}, {}
        try:
            if proc.stdout.readline().strip() != b'ready':
                raise RuntimeError(proc.stderr.read().decode('utf8', 'replace')[:900])
            if stages:
                counts['ready'] = proc.io_counters().write_bytes
            start = time.perf_counter()
            proc.stdin.write(b'go\n')
            proc.stdin.flush()
            while proc.poll() is None:
                if stages and (folder / (stages[0] + '.ready')).exists():
                    name = stages.pop(0)
                    counts[name] = proc.io_counters().write_bytes
                    marks[name] = 1000*(time.perf_counter()-start)
                    # Clone a quiescent durable image in the parent, outside
                    # the worker's counters. Never copy installation data.
                    if name in ('additions', 'deletions'):
                        dest = 'before-delete' if name == 'additions' else 'before-merge'
                        shutil.copytree(folder/'router', folder/dest)
                    proc.stdin.write((name + '\n').encode('ascii'))
                    proc.stdin.flush()
                if 'stopped' in marks:
                    proc.wait(timeout=30)
                    break
                try:
                    row = metrics(proc, proc.pid, {})
                except (psutil.NoSuchProcess, OSError):
                    if proc.poll() is not None:
                        break
                    raise
                ms = 1000*(time.perf_counter()-start)
                samples.append([round(ms, 2), row['privateWS'], row['privateCommit']])
                if ms > 80000:
                    raise TimeoutError('Memory worker did not exit')
                time.sleep(.01)
            if proc.returncode:
                raise RuntimeError(proc.stderr.read().decode('utf8', 'replace')[:900])
            if stages:
                raise RuntimeError('Missing persistence boundary: ' + stages[0])
            report = json.loads(proc.stdout.read())
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=5)
            for stream in [proc.stdin,proc.stdout,proc.stderr]:
                stream.close()
        if kind == 'router':
            body = (folder/'router/state.json').read_bytes()
            if json.loads(body)['callbackCursors'] != dict(claude=16):
                raise RuntimeError('Last change did not survive')
            report.update(stateBytes=len(body), stateHash=hashlib.sha256(body).hexdigest())
        if kind == 'persistence':
            report.update(writeBytes=write_totals(counts), writeCounters=counts, boundariesMs=marks)
            for phase in ('daily', 'checkpoint', 'shutdown'):
                if report['writeBytes'][phase] != report['publishedBytes'][phase]:
                    raise RuntimeError('Process write count differs from committed state bytes for '+phase)
        if len(samples)<8:
            raise RuntimeError('Too few memory samples')
        for i,k in enumerate(('privateWS','privateCommit'),1):
            ms = marks.get('checkpointed', report['activeMs'])
            readings = [s[i]/1048576 for s in samples if s[0] <= ms]
            quiet = [s[i]/1048576 for s in samples if ms+600 <= s[0] <= ms+1400]
            report[k] = dict(median=round(statistics.median(readings),2), peak=round(max(readings),2),
                             afterBurst=round(statistics.median(quiet),2))
            if marks:
                daily = [s[i]/1048576 for s in samples if marks['started'] <= s[0] <= marks['deletions']]
                if not daily:
                    raise RuntimeError('Missing persistence memory samples')
                report[k].update(dailyMedian=round(statistics.median(daily),2), dailyPeak=round(max(daily),2),
                                 throughClosePeak=round(max(s[i] for s in samples)/1048576,2))
        print(kind, variant, report['privateWS'], round(report['ms']), report.get('stateBytes',''),
              report.get('writeBytes',''), flush=True)
        return dict(variant=variant, kind=kind, measurements=report, samples=samples)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('baseline',type=Path,help='Trusted source snapshot (persistence only needs peer-router.mjs and router-state-store.mjs)')
    parser.add_argument('--rounds',type=int,choices=(1,2,4),default=2)
    parser.add_argument('--only',choices=('router','relay','relay-large','persistence'))
    args=parser.parse_args()
    folder=ROOT / 'runtime/memory-lab' / uuid.uuid4().hex[:12]
    folder.mkdir(parents=True)
    print(folder,flush=True)
    cases=['router','1024','4096']
    if args.only:
        cases=cases[1:] if args.only=='relay' else [args.only]
    rows=[]
    for i in range(args.rounds):
        for kind in cases:
            for variant in (['before','after'] if i%2==0 else ['after','before']):
                row=trial(kind,variant,args.baseline.resolve())
                row['round']=i+1
                rows.append(row)
                (folder/'samples.json').write_text(json.dumps(rows),encoding='utf8')
    summary={}
    for kind in cases:
        group=[r for r in rows if r['kind']==kind]
        for key in ('node','checksum','stateHash','stateBytes','notModified','inputBytes'):
            if len({row['measurements'].get(key) for row in group})!=1:
                raise RuntimeError('Inconsistent result for '+key)
        summary[kind]={}
        for variant in ('before','after'):
            data=[r['measurements'] for r in group if r['variant']==variant]
            if len({r['revision'] for r in data})!=1:
                raise RuntimeError('Source changed while measuring')
            stats={k:{m:round(statistics.median(r[k][m] for r in data),2) for m in data[0][k]}
                   for k in ('privateWS','privateCommit')}
            stats['elapsedMs']=round(statistics.median(r['activeMs'] for r in data),2)
            if kind == 'relay-large':
                for key in ('iterations','kib','status','wireBytesPerRequest'):
                    stats[key]=data[0][key]
            if kind == 'persistence':
                stats['writeBytes']={k:statistics.median(r['writeBytes'][k] for r in data) for k in data[0]['writeBytes']}
                for key in ('dailyMs','checkpointMs','dailyWithCheckpointMs'):
                    stats[key]=round(statistics.median(r[key] for r in data),2)
                for key in ('forcedCheckpoint','inputBytes','saves','stateHash','restored','publishedBytes'):
                    stats[key]=data[0][key]
            summary[kind][variant]=stats
    (folder/'summary.json').write_text(json.dumps(summary,indent=2),encoding='utf8')


if __name__=='__main__':
    main()
