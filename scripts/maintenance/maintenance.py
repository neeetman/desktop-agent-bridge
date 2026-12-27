"""Archive expired bridge-generated protocol files, verify the archive, then unlink;
remove write temps abandoned by a killed writer.

Unknown outcomes, active tasks, pending decisions, protected chats, user files and
fixed versioned guides are always retained. Default invocation is a dry run.
"""
import sys as _bridge_sys
from pathlib import Path as _BridgePath
_bridge_sys.path.insert(0, str(_BridgePath(__file__).resolve().parents[1] / 'lib'))
from bridge_paths import ROOT, source_file
import argparse,datetime,hashlib,json,pathlib,re,stat,zipfile

TERMINAL={'completed','replied','failed','interrupted','expired'}
UUID=r'[a-f0-9]{8}-[a-f0-9-]{27}'
def read(file,default):
 try:return json.loads(file.read_text(encoding='utf8'))
 except (OSError,ValueError):return default

TABLES={'messages','jobs','keys'}
def revision(file):
 info=file.lstat()
 if not stat.S_ISREG(info.st_mode):raise ValueError('Expected regular state file')
 return info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns

def valid_tables(tables):
 if not isinstance(tables,dict) or set(tables)!=TABLES:return False
 for name,rows in tables.items():
  if not isinstance(rows,dict):return False
  for key,row in rows.items():
   if not isinstance(row,dict):return False
   if name!='keys' and (row.get('id',key)!=key or not isinstance(row.get('status'),str)):return False
 return True

def protocol_state(file):
 """An unreadable or changing generation never authorizes protocol-file cleanup."""
 try:
  before=revision(file)
  envelope=json.loads(file.read_text(encoding='utf8'))
  if not isinstance(envelope,dict):return {}
  if 'routerDelta' not in envelope:return envelope if revision(file)==before else {}
  if type(envelope['routerDelta']) is not int or envelope['routerDelta']!=1:return {}
  base_id,digest=envelope.get('base'),envelope.get('sha256')
  if not isinstance(base_id,str) or not re.fullmatch('[0-9a-f]{32}',base_id):return {}
  if not isinstance(digest,str) or not re.fullmatch('[0-9a-f]{64}',digest):return {}
  state,changes=envelope.get('state'),envelope.get('changes')
  if not isinstance(state,dict) or not all(k in state and state[k] is None for k in TABLES):return {}
  if not isinstance(state.get('decisions'),dict) or not valid_tables(changes):return {}
  base_file=file.with_name(f'state.base-{base_id}.json')
  base_before=revision(base_file)
  data=base_file.read_bytes()
  if hashlib.sha256(data).hexdigest()!=digest:return {}
  tables=json.loads(data.decode('utf8'))
  if not valid_tables(tables):return {}
  for key,table in tables.items():
   table.update(changes[key])  # Every changed entry replaces the whole row.
   state[key]=table
  if revision(base_file)!=base_before or revision(file)!=before:return {}
  return state
 except (OSError,ValueError,RecursionError,OverflowError):
  # Decoder errors can include credentials or message text.
  return {}

def eligible(state,kind,identifier,protected):
 try:
  record=state.get('messages' if kind=='message' else 'tasks',{}).get(identifier)
  if not record or record.get('status') not in TERMINAL:return False
  if record.get('threadId') in protected or record.get('to',{}).get('threadId') in protected or record.get('from',{}).get('threadId') in protected:return False
  if kind=='message' and state.get('jobs',{}).get(identifier,{}).get('status') not in TERMINAL:return False
  return not any(d.get('taskId')==identifier and d.get('status') not in ['answered','cancelled'] for d in state.get('decisions',{}).values())
 except (AttributeError,TypeError):return False

def plan(runtime,days=7,now=None):
 runtime=runtime.resolve();now=now or datetime.datetime.now(datetime.timezone.utc).timestamp()
 protected=set(read(runtime/'router/protected-threads.json',{}).get('threadIds',[]));items=[]
 for file in runtime.rglob('*'):
  if not file.is_file() or now-file.stat().st_mtime<days*86400:continue
  match=re.fullmatch(rf'(message|guide|task-callback)-({UUID})\.(md|json)',file.name)
  if not match:continue
  file.resolve().relative_to(runtime)
  kind,identifier,_=match.groups()
  if not eligible(protocol_state(file.parent/'state.json'),kind,identifier,protected):continue
  data=file.read_bytes();items.append({'path':str(file),'relative':file.relative_to(runtime).as_posix(),'sha256':hashlib.sha256(data).hexdigest()})
 return items
def archive(runtime,archive_root,items):
 runtime=runtime.resolve();archive_root=archive_root.resolve();archive_root.mkdir(parents=True,exist_ok=True)
 stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ');target=archive_root/f'desktop-bridge-protocol-{stamp}.zip'
 with zipfile.ZipFile(target,'x',compression=zipfile.ZIP_DEFLATED) as z:
  for item in items:
   file=pathlib.Path(item['path']).resolve();file.relative_to(runtime)
   data=file.read_bytes()
   if hashlib.sha256(data).hexdigest()!=item['sha256']:raise RuntimeError('Protocol file changed; cleanup cancelled')
   z.writestr(item['relative'],data)
  z.writestr('manifest.json',json.dumps(items,indent=2))
 with zipfile.ZipFile(target) as z:
  if z.testzip():raise RuntimeError('Archive CRC verification failed')
  for item in items:
   if hashlib.sha256(z.read(item['relative'])).hexdigest()!=item['sha256']:raise RuntimeError('Archive readback hash mismatch')
 # Re-evaluate ownership/state immediately before unlink, after archive readback.
 eligible={item['path'] for item in plan(runtime)}
 removed=0
 for item in items:
  file=pathlib.Path(item['path']).resolve();file.relative_to(runtime)
  if str(file) in eligible and hashlib.sha256(file.read_bytes()).hexdigest()==item['sha256']:file.unlink();removed+=1
 return {'archive':str(target),'archived':len(items),'removed':removed}
# writeJson stages `<file>.<uuid>.tmp` and renames it over the target in milliseconds;
# one older than an hour was left by a killed writer. It is a partial copy of bridge
# state (possibly with credentials), so it is removed rather than archived.
TEMP=re.compile(r'.+\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp')
def orphan_temps(runtime,minutes=60,now=None):
 now=now or datetime.datetime.now(datetime.timezone.utc).timestamp()
 return [file for file in runtime.rglob('*.tmp') if file.is_file() and TEMP.fullmatch(file.name) and now-file.stat().st_mtime>=minutes*60]
def remove_temps(runtime,files):
 removed=0
 for file in files:
  file.resolve().relative_to(runtime.resolve())
  try:file.unlink();removed+=1
  except FileNotFoundError:pass
 return removed
def main():
 parser=argparse.ArgumentParser();root=ROOT
 parser.add_argument('--runtime',type=pathlib.Path,default=root/'runtime');parser.add_argument('--archive',type=pathlib.Path,default=root/'archive');parser.add_argument('--apply',action='store_true');args=parser.parse_args()
 items=plan(args.runtime);temps=orphan_temps(args.runtime)
 result=archive(args.runtime,args.archive,items) if args.apply and items else {'candidates':len(items),'applied':args.apply,'paths':[item['relative'] for item in items]}
 result['orphanTemps']={'removed':remove_temps(args.runtime,temps)} if args.apply else {'candidates':len(temps)}
 print(json.dumps(result,ensure_ascii=False))
if __name__=='__main__':main()
