// Stand-in for a supervised bridge service: it owns a fixed localhost port the
// way the router owns 43130, and exits with code 1 when the port is taken.
import http from 'node:http';
const server=http.createServer((request,response)=>{response.writeHead(503,{'Content-Type':'application/json'});response.end('{"code":"SERVICE_INITIALIZING"}');});
server.once('error',error=>{console.error(error.code);process.exit(1);});
server.listen(Number(process.argv[2]??0),'127.0.0.1',()=>process.send({port:server.address().port}));
