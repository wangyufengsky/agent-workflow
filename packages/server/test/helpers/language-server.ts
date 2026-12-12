/** 一次性 stdio 测试服务。拒绝继承控制凭据，离线标志缺失时停止。 */
export const diagnosticServer = String.raw`
if(process.env.OPENCODE_CONFIG_CONTENT?.includes('Bearer ')||process.env.AW_API_TOKEN)process.exit(1);
if(process.argv[2]==='offline'&&(process.env.OPENCODE_DISABLE_LSP_DOWNLOAD!=='1'||process.env.npm_config_offline!=='true'))process.exit(2);
function send(message){
 const raw=JSON.stringify({jsonrpc:'2.0',...message});
 process.stdout.write('Content-Length: '+Buffer.byteLength(raw)+'\r\n\r\n'+raw);
}
const pull=process.argv.includes('pull');
let diagnostics=[];
let buffer=Buffer.alloc(0);
for await(const part of process.stdin){
 buffer=Buffer.concat([buffer,part]);
 for(;;){
  const blank=buffer.indexOf('\r\n\r\n');
  if(blank<0)break;
  const size=Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0,blank).toString())[1]);
  const end=blank+4+size;
  if(buffer.length<end)break;
  const {id,method,params}=JSON.parse(buffer.subarray(blank+4,end).toString());
  buffer=buffer.subarray(end);
  if(method==='initialize')send({id,result:{capabilities:pull?{diagnosticProvider:{}}:{}}});
  if(method==='textDocument/didOpen'){
   const {uri,text}=params.textDocument;
   const start={line:2,character:3};
   diagnostics=text.includes('broken')?[{range:{start,end:{line:2,character:9}},severity:1,message:'fixture: expected a value'}]:[];
   if(!pull)send({method:'textDocument/publishDiagnostics',params:{uri,diagnostics}});
  }
  if(method==='textDocument/diagnostic')send({id,result:{kind:'full',items:diagnostics}});
 }
}
`;
