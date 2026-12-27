import contextlib,hashlib,io,unittest,tempfile,pathlib,json,os,time,zipfile
from unittest.mock import patch
from maintenance import plan,archive,orphan_temps,remove_temps
class RetentionTest(unittest.TestCase):
 def test_only_old_terminal_generated_files_are_archived(self):
  with tempfile.TemporaryDirectory(prefix='bridge-retention-') as directory:
   root=pathlib.Path(directory);runtime=root/'runtime';runtime.mkdir();identifier='12345678-1234-1234-1234-123456789012'
   f=runtime/f'guide-{identifier}.md';f.write_text('unique protocol evidence');os.utime(f,(time.time()-9*86400,)*2)
   state={'tasks':{identifier:{'status':'running','threadId':'chat'}}};(runtime/'state.json').write_text(json.dumps(state));self.assertEqual(plan(runtime),[])
   state['tasks'][identifier]['status']='completed';(runtime/'state.json').write_text(json.dumps(state));items=plan(runtime);self.assertEqual(len(items),1)
   result=archive(runtime,root/'archive',items);self.assertEqual(result['removed'],1);self.assertFalse(f.exists())
   with zipfile.ZipFile(result['archive']) as z:self.assertEqual(z.read(f.name),b'unique protocol evidence')
 def test_protected_unknown_and_fixed_guides_are_retained(self):
  with tempfile.TemporaryDirectory(prefix='bridge-retention-') as directory:
   runtime=pathlib.Path(directory);(runtime/'router').mkdir();identifier='12345678-1234-1234-1234-123456789012'
   (runtime/'router/protected-threads.json').write_text(json.dumps({'threadIds':['L1']}));(runtime/'state.json').write_text(json.dumps({'tasks':{identifier:{'status':'completed','threadId':'L1'}}}))
   for name in [f'guide-{identifier}.md','guide-v2.md','user-report.md']:
    f=runtime/name;f.write_text('keep');os.utime(f,(time.time()-9*86400,)*2)
   self.assertEqual(plan(runtime),[])
class RouterDeltaRetentionTest(unittest.TestCase):
 def setUp(self):
  temp=tempfile.TemporaryDirectory(prefix='bridge-retention-delta-')
  self.addCleanup(temp.cleanup)
  # plan() resolves its paths; a short 8.3 temp path would never equal them.
  self.runtime=pathlib.Path(temp.name).resolve()/'runtime'
  directory=self.runtime/'router';directory.mkdir(parents=True)
  self.identifier='12345678-1234-1234-1234-123456789012'
  self.message=directory/f'message-{self.identifier}.md'
  self.message.write_text('synthetic file')
  os.utime(self.message,(time.time()-9*86400,)*2)
  self.file=directory/'state.json'
  self.base=directory/('state.base-'+'a'*32+'.json')
  self.tables={'messages':{self.identifier:{'id':self.identifier,'status':'completed','text':'合成测试'}},
               'jobs':{self.identifier:{'id':self.identifier,'status':'completed'}},'keys':{}}
  self.delta={'routerDelta':1,'base':'a'*32,'sha256':'',
              'state':{'version':1,'messages':None,'jobs':None,'keys':None,'decisions':{},'health':{}},
              'changes':{'messages':{},'jobs':{},'keys':{}}}
  self.publish()
 def publish(self):
  data=(json.dumps(self.tables,ensure_ascii=False)+'\r\n').encode('utf8')
  self.base.write_bytes(data)
  self.delta['sha256']=hashlib.sha256(data).hexdigest()
  self.file.write_text(json.dumps(self.delta),encoding='utf8')
 def test_full_row_overlay_and_archive_recheck(self):
  self.assertEqual(len(plan(self.runtime)),1)
  self.tables['messages'][self.identifier]['to']={'threadId':'protected'}
  (self.file.parent/'protected-threads.json').write_text('{"threadIds":["protected"]}')
  self.publish()
  self.assertEqual(plan(self.runtime),[])
  self.delta['changes']['messages'][self.identifier]={'status':'completed','id':self.identifier}
  self.publish()
  items=plan(self.runtime)
  self.assertEqual(len(items),1)
  self.delta['changes']['jobs'][self.identifier]={'status':'unknown','id':self.identifier}
  self.publish()
  self.assertEqual(plan(self.runtime),[])
  result=archive(self.runtime,self.runtime.parent/'archive',items)
  self.assertEqual(result['removed'],0)
  self.assertTrue(self.message.exists())
 def test_new_message_and_pending_decision(self):
  self.delta['changes']=self.tables
  self.tables={'messages':{},'jobs':{},'keys':{}}
  self.publish()
  self.assertEqual(len(plan(self.runtime)),1)
  self.delta['state']['decisions']={'d':{'taskId':self.identifier,'status':'pending'}}
  self.publish()
  self.assertEqual(plan(self.runtime),[])
 def test_bad_versions_names_hashes_or_shapes_never_authorize_cleanup(self):
  for update in [{'routerDelta':True},{'routerDelta':2},{'base':'../invalid'},{'base':'A'*32},
                 {'base':'b'*32},{'sha256':'0'*64},{'sha256':'short'},
                 {'changes':{'messages':{},'jobs':{}}},{'changes':{'messages':{},'jobs':{},'keys':[]}},
                 {'state':{**self.delta['state'],'jobs':{}}},{'state':{**self.delta['state'],'decisions':[]}}]:
   self.file.write_text(json.dumps({**self.delta,**update}))
   self.assertEqual(plan(self.runtime),[])
  self.delta['changes']['jobs'][self.identifier]=None
  self.publish()
  self.assertEqual(plan(self.runtime),[])
  self.delta['changes']['jobs'].clear()
  self.tables['messages'][self.identifier]['id']='wrong'
  self.publish()
  self.assertEqual(plan(self.runtime),[])
  self.tables['messages'][self.identifier]['id']=self.identifier
  self.tables['keys']=None
  self.publish()
  self.assertEqual(plan(self.runtime),[])
 def test_corrupt_or_changed_generation_is_skipped_without_output(self):
  output=io.StringIO()
  with contextlib.redirect_stdout(output),contextlib.redirect_stderr(output):
   data=b'{"private":"synthetic'
   self.base.write_bytes(data)
   self.file.write_text(json.dumps({**self.delta,'sha256':hashlib.sha256(data).hexdigest()}))
   self.assertEqual(plan(self.runtime),[])
   self.publish()
   original=pathlib.Path.read_bytes
   def replace(file):
    data=original(file)
    if file==self.base:
     self.file.write_text('{}')
    return data
   with patch.object(pathlib.Path,'read_bytes',replace):self.assertEqual(plan(self.runtime),[])
  self.assertEqual(output.getvalue(),'')
class OrphanTempTest(unittest.TestCase):
 def test_only_old_write_temps_are_removed(self):
  with tempfile.TemporaryDirectory(prefix='bridge-temps-') as directory:
   runtime=pathlib.Path(directory);(runtime/'router').mkdir()
   old=runtime/'router/state.json.12345678-1234-1234-1234-123456789012.tmp';old.write_text('{"token":"x"}');os.utime(old,(time.time()-2*3600,)*2)
   fresh=runtime/'router/state.json.aaaaaaaa-1234-1234-1234-123456789012.tmp';fresh.write_text('{}')
   other=runtime/'notes.tmp';other.write_text('user file');os.utime(other,(time.time()-2*3600,)*2)
   found=orphan_temps(runtime);self.assertEqual(found,[old])
   self.assertEqual(remove_temps(runtime,found),1);self.assertFalse(old.exists());self.assertTrue(fresh.exists());self.assertTrue(other.exists())
if __name__=='__main__':unittest.main()
