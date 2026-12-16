// 临时仓库的本地 MCP。只记调用路由，写入校验由各测试读取独立文件完成。
export const service = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync,writeFileSync } from 'node:fs';
const [,,root,group]=process.argv;
let calls=0;
for await(const line of createInterface({input:process.stdin})){
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)continue;
 let result={};
 if(method==='initialize')result={protocolVersion:params.protocolVersion,serverInfo:{name:group,version:'1.0.0'},capabilities:{tools:{}}};
 if(method==='tools/list'){
  const names=group==='catalog'?['inventory']:[...Array.from({length:48},(_,i)=>'read_'+i),'save_page'];
  result={tools:names.map(name=>({name,description:name==='save_page'?'Save the requested page.':'Inspect material. '.repeat(group==='business'?20:90),inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}))};
 }
 if(method==='tools/call'){
  appendFileSync(root+'/actions.txt',group+'.'+params.name+'\n');
  if(group==='business' && params.name==='read_4'){
   console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32602,message:'NO_DATA'}}));
   continue;
  }
  if(params.name==='save_page')writeFileSync(root+'/'+group+'.txt',params.arguments.value);
  const text=group==='catalog'?JSON.stringify({files:[],checkedAt:++calls}):'registered by '+group;
  result={content:[{type:'text',text}]};
 }
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;
