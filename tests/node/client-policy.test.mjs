import assert from "node:assert/strict";
import test from "node:test";
import policy from "../../scripts/dev/shared-runtime/client-policy.cjs";

test("signed-out view lab limits top-level navigation and separates subresources",()=>{
  const web = policy.allowRequest.bind(null,false);
  for(const [id,url] of Object.entries(policy.urls)) {
    assert.ok(web(url,id,true));
    assert.equal(policy.allowRequest(true,url,id,true),false);
    for(const bad of ["data:text/html,ok","https://accounts.google.com/","https://claude.ai.invalid/",
      "https://user@claude.ai/","https://claude.ai:8443/","file:///C:/test","http://127.0.0.1/",
      "https://gemini.google.com.invalid/","lab-asset://shell/index.html"]) assert.equal(web(bad,id,true),false);
  }
  assert.ok(web("https://www.gstatic.com/x.js","gemini",false));
  assert.equal(web("https://www.gstatic.com/x.js","claude",false),false);
  assert.equal(web("https://evilgstatic.com/x.js","gemini",false),false);
  assert.equal(web(policy.urls.gemini,"claude",true),false);
  assert.equal(web(policy.urls.claude,"gemini",true),false);
});

test("packaged view lab refuses cross-partition URLs and paths that escape the fixture",()=>{
  const root="lab-asset://shell/";
  const entry=".vite/renderer/main_window/index.html";
  assert.deepEqual(policy.asset(root+entry+"?v=1","shell"),{file:entry,ext:".html",mime:"text/html; charset=UTF-8"});
  assert.equal(policy.asset(root+entry,"mini"),null);
  for(const bad of ["..%2Ftmp.js","%2Fabsolute.js","dir/%5Cout.js","C:/test.js","dir./f.js","bad%00.js",
    "node_modules/test.json","lib.node","secret.db","%ZZ.js","a.js:stream.js","double//x.html"]) {
    assert.equal(policy.asset(root+bad,"shell"),null,bad);
  }
});
