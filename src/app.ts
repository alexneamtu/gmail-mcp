import express,{type Request,type Response,type NextFunction} from 'express';
import Provider,{errors,type Configuration} from 'oidc-provider';
import {generateKeyPairSync,randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {parse} from 'node:querystring';
import {NodeStreamableHTTPServerTransport} from '@modelcontextprotocol/node';
import {Store} from './store.js';
import type {Config} from './config.js';
import {MailTools,type GmailApi} from './tools.js';
import {GoogleIdentity,type Identity} from './identity.js';
import {publicPages} from './public-pages.js';
import {accountStatus} from './accounts.js';
import {consentPage,authorizationError} from './ui.js';

// Claude Code refreshes once 300 s remain; a longer lifetime stops it rotating on every call.
const ACCESS_TOKEN_TTL=3600;
const REFRESH_GRACE_MS=60_000;
const random=()=>randomBytes(32).toString('base64url');
const digest=(s:string)=>createHash('sha256').update(s).digest('base64url');
const same=(a:unknown,b:unknown)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export const CLIENT_ID='claude-gmail';
export const CLAUDE_CALLBACK='https://claude.ai/api/mcp/auth_callback';
export const CODEX_CLIENT_ID='codex-gmail';
export const CODEX_CALLBACK='http://127.0.0.1:18989/callback';
export const CLAUDE_CODE_CLIENT_ID='claude-code-gmail';
export const CLAUDE_CODE_CALLBACK='http://localhost:18989/callback';
export const OPENCODE_CLIENT_ID='opencode-gmail';
export const OPENCODE_CALLBACK='http://127.0.0.1:19876/mcp/oauth/callback';
export const VSCODE_CLIENT_ID='vscode-gmail';
export const VSCODE_CALLBACK='http://127.0.0.1:33418';
export const VSCODE_WEB_CALLBACK='https://vscode.dev/redirect';
export const CHATGPT_CLIENT_ID='chatgpt-gmail';
export const CHATGPT_CALLBACK='https://chatgpt.com/connector_platform_oauth_redirect';
export const GROKBOT_CLIENT_ID='grokbot-gmail';
export const GROKBOT_CALLBACK='https://www.cursor.com/agents/mcp/oauth/callback';
export const GROKBOT_LOCAL_CALLBACK='http://localhost:8787/callback';
export const ANTIGRAVITY_CLIENT_ID='antigravity-gmail';
export const ANTIGRAVITY_CALLBACK='https://antigravity.google/oauth-callback';

export function initializeProviderSecrets(store:Store):void {
  if(!store.get('Settings','provider')){
    const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
    store.put('Settings','provider',{jwks:{keys:[{...privateKey.export({format:'jwk'}),kid:random(),use:'sig',alg:'RS256'}]},cookieKeys:[random(),random()]});
  }
}
export function createApp(config:Config,store:Store,api:GmailApi,identity?:Identity){
  const settings=store.get('Settings','provider');const owner=store.get('Settings','owner');
  if(!settings||!owner?.sub||owner.email!==config.ownerEmail)throw new Error('Initialize secrets and enroll the owner before starting');
  const resource=config.origin+'/mcp';const secure=config.origin.startsWith('https:');
  const currentOwner=()=>{const p=store.get('Settings','owner');return p?.email===config.ownerEmail&&!p.disabled?p.sub:undefined;};
  const google=identity??new GoogleIdentity(config,store);
  class Adapter {
    constructor(private model:string){}
    async upsert(id:string,payload:any,expiresIn?:number){store.put(this.model,id,payload,expiresIn);}
    async find(id:string){return store.get(this.model,id);}
    async findByUid(uid:string){return store.find(this.model,'uid',uid);}
    async findByUserCode(code:string){return store.find(this.model,'user_code',code);}
    async destroy(id:string){store.delete(this.model,id);}
    async revokeByGrantId(id:string){store.revokeGrant(id);}
    async consume(id:string){
      const record=store.get(this.model,id);
      if(!store.consume(this.model,id)){
        if(record?.grantId){console.warn(`event=grant_revoked route=consume model=${this.model} client=${record.clientId??'unknown'}`);store.revokeGrant(record.grantId);}
        throw new errors.InvalidGrant('Credential unavailable or already used');
      }
    }
  }
  const configuration:Configuration={
    adapter:Adapter,jwks:settings.jwks,cookies:{keys:settings.cookieKeys,long:{secure,sameSite:'lax',httpOnly:true},short:{secure,sameSite:'lax',httpOnly:true}},
    clients:[{client_id:CLIENT_ID,client_name:'Personal Gmail connector',redirect_uris:[CLAUDE_CALLBACK],
      response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      {client_id:CODEX_CLIENT_ID,client_name:'Codex Gmail connector',application_type:'native',redirect_uris:[CODEX_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      // Claude Code uses localhost; web registration enforces its exact port and path.
      {client_id:CLAUDE_CODE_CLIENT_ID,client_name:'Claude Code Gmail connector',application_type:'web',redirect_uris:[CLAUDE_CODE_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      // OpenCode's fixed callback uses web registration to enforce the exact port.
      {client_id:OPENCODE_CLIENT_ID,client_name:'OpenCode Gmail connector',application_type:'web',redirect_uris:[OPENCODE_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      // VS Code may select another available native loopback port.
      {client_id:VSCODE_CLIENT_ID,client_name:'VS Code Gmail connector',application_type:'native',redirect_uris:[VSCODE_CALLBACK,VSCODE_WEB_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      {client_id:CHATGPT_CLIENT_ID,client_name:'ChatGPT Gmail connector',application_type:'web',redirect_uris:[CHATGPT_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      {client_id:GROKBOT_CLIENT_ID,client_name:'Grok Bot Gmail connector',application_type:'web',redirect_uris:[GROKBOT_CALLBACK,GROKBOT_LOCAL_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'},
      {client_id:ANTIGRAVITY_CLIENT_ID,client_name:'Antigravity Gmail connector',application_type:'web',redirect_uris:[ANTIGRAVITY_CALLBACK],
        response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'}],
    // Refresh tokens are unconditional; advertising offline_access makes some clients refresh an ungranted scope.
    scopes:['openid','mcp'],pkce:{required:()=>true},rotateRefreshToken:true,
    issueRefreshToken:()=>true,
    // Claude Code never requests offline_access; without this its refresh token dies with the one-hour login session.
    expiresWithSession:async()=>false,
    ttl:{AccessToken:ACCESS_TOKEN_TTL,AuthorizationCode:60,RefreshToken:30*86400,Session:3600,Interaction:600,Grant:30*86400},
    features:{devInteractions:{enabled:false},registration:{enabled:false},revocation:{enabled:true},userinfo:{enabled:false},
      resourceIndicators:{enabled:true,defaultResource:()=>resource,useGrantedResource:()=>true,
        getResourceServerInfo:(_ctx,indicator)=>{if(indicator!==resource)throw new errors.InvalidTarget();return {scope:'mcp',audience:resource,accessTokenFormat:'opaque',accessTokenTTL:ACCESS_TOKEN_TTL};}}},
    routes:{authorization:'/authorize',token:'/token',revocation:'/revoke',jwks:'/jwks'},
    interactions:{url:(_ctx,interaction)=>`/interaction/${interaction.uid}`},
    findAccount:(_ctx,id)=>id===currentOwner()?{accountId:id,async claims(){return {sub:id};}}:undefined,
    renderError:async ctx=>{ctx.type='html';ctx.body=authorizationError('Authorization failed. Start a new connection using the configured client and callback.');},
  };
  const provider=new Provider(config.origin,configuration);provider.proxy=true;
  provider.on('server_error',()=>console.error('event=oidc_server_error'));
  const grantLog=(grantType:unknown,client:unknown,outcome:string)=>console.info(`event=token_grant grant_type=${grantType??'unknown'} client=${client??'unknown'} outcome=${outcome}`);
  provider.on('grant.success',ctx=>grantLog(ctx.oidc.params?.grant_type,ctx.oidc.client?.clientId,'success'));
  provider.on('grant.error',(ctx,err:any)=>grantLog(ctx.oidc.params?.grant_type,ctx.oidc.client?.clientId,err?.error??'error'));
  provider.on('grant.revoked',ctx=>console.warn(`event=grant_revoked route=${ctx.oidc.route} client=${ctx.oidc.client?.clientId??'unknown'}`));
  // Concurrent sessions sharing one refresh token can present it again just after another rotated it.
  // An identical request within the grace window gets the original answer (one token lineage); later reuse still revokes the grant.
  const rotations=new Map<string,{at:number,result:Promise<any>}>();
  provider.use(async(ctx,next)=>{
    if(ctx.method!=='POST'||ctx.path!=='/token'||!ctx.is('application/x-www-form-urlencoded'))return next();
    const chunks:Buffer[]=[];let size=0;
    for await(const chunk of ctx.req){size+=chunk.length;if(size>56*1024)ctx.throw(413);chunks.push(chunk);}
    const raw=Buffer.concat(chunks).toString();const body=parse(raw);(ctx.request as any).body=body;
    if(body.grant_type!=='refresh_token'||typeof body.refresh_token!=='string')return next();
    const key=digest(raw+'\n'+(ctx.get('authorization')));const now=Date.now();
    for(const [k,v] of rotations)if(now-v.at>=REFRESH_GRACE_MS)rotations.delete(k);
    const earlier=rotations.get(key);
    if(earlier){
      const result=await earlier.result;
      const successor=result&&await provider.RefreshToken.find(result.refresh_token);
      if(successor&&!successor.consumed){ctx.status=200;ctx.body=result;grantLog('refresh_token',body.client_id,'grace_replay');return;}
      return next();
    }
    let settle!:(result:any)=>void;
    rotations.set(key,{at:now,result:new Promise(r=>settle=r)});
    try{await next();}finally{
      const result=ctx.status===200&&(ctx.body as any)?.refresh_token?ctx.body:undefined;
      if(!result)rotations.delete(key);
      settle(result);
    }
  });
  const app=express();app.disable('x-powered-by');app.set('trust proxy','loopback');
  const loginCookie=secure?'__Host-gmail-login':'gmail-login';
  const cookie=(req:Request)=>req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith(loginCookie+'='))?.slice(loginCookie.length+1);
  app.use((req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
    if(req.headers.host!==new URL(config.origin).host)return void res.status(400).send('Invalid host');
    const origin=req.headers.origin;
    if(origin&&origin!==config.origin&&origin!=='https://claude.ai')return void res.status(403).send('Origin denied');
    if(origin)res.set({'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Headers':'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id','Access-Control-Allow-Methods':'GET, POST, DELETE, OPTIONS','Access-Control-Expose-Headers':'WWW-Authenticate, MCP-Session-Id'});
    if(req.method==='OPTIONS')return void res.sendStatus(204);
    next();
  });
  app.get('/healthz',(_req,res)=>res.json({status:'ok'}));
  const metadata={resource,authorization_servers:[config.origin],scopes_supported:['mcp'],bearer_methods_supported:['header']};
  app.get(['/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-protected-resource'],(_req,res)=>res.json(metadata));
  app.use(publicPages());
  const guard=async(req:Request,res:Response,next:NextFunction)=>{
    const deny=()=>{
      res.set('WWW-Authenticate',`Bearer resource_metadata="${config.origin}/.well-known/oauth-protected-resource/mcp"`);
      res.status(401).json({error:'unauthorized'});
    };
    try{
      const value=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{16,2048})$/)?.[1];
      const token=value?await provider.AccessToken.find(value):undefined;
      const grant=token?.grantId?await provider.Grant.find(token.grantId):undefined;
      const owner=currentOwner();
      if(!token||!grant||!owner)return void deny();
      if(token.accountId!==owner||grant.accountId!==owner)return void deny();
      if(token.aud!==resource)return void deny();
      if(!token.scope?.split(' ').includes('mcp'))return void deny();
      next();
    }catch{deny();}
  };
  app.all('/mcp',guard);
  app.post('/mcp',express.json({limit:'256kb'}),async(req,res)=>{
    const server=new MailTools(config,api,account=>accountStatus(config,store,account)).server();
    const transport=new NodeStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on('close',()=>{void transport.close();void server.close();});
    await server.connect(transport);await transport.handleRequest(req,res,req.body);
  });
  app.all('/mcp',(_req,res)=>res.set('Allow','POST').sendStatus(405));
  app.get('/interaction/:uid',async(req,res)=>{
    const interaction=await provider.interactionDetails(req,res);
    if(interaction.uid!==req.params.uid||!currentOwner())return void res.status(403).type('html').send(authorizationError('Owner login is unavailable. Check owner enrollment and whether connector access was revoked.'));
    if(interaction.prompt.name==='login'){
      const state=random(),nonce=random(),verifier=random(),binding=random();
      store.put('GoogleLogin',state,{uid:interaction.uid,nonce,verifier,binding:digest(binding)},600);
      res.cookie(loginCookie,binding,{secure,httpOnly:true,sameSite:'lax',path:'/',maxAge:600000});
      return void res.redirect(303,google.start(state,nonce,digest(verifier)));
    }
    if(interaction.prompt.name!=='consent'||interaction.session?.accountId!==currentOwner())return void res.sendStatus(403);
    const csrf=random();store.put('Consent',interaction.uid,{csrf},600);
    const clientNames:Record<string,string>={[CLIENT_ID]:'Claude',[CODEX_CLIENT_ID]:'Codex',[CLAUDE_CODE_CLIENT_ID]:'Claude Code',[OPENCODE_CLIENT_ID]:'OpenCode',[VSCODE_CLIENT_ID]:'VS Code',[CHATGPT_CLIENT_ID]:'ChatGPT',[GROKBOT_CLIENT_ID]:'Grok Bot',[ANTIGRAVITY_CLIENT_ID]:'Antigravity'};
    const clientName=clientNames[String(interaction.params.client_id)]!;
    // The provider has already validated this registered client's exact callback (native loopback ports may vary).
    const callback=String(interaction.params.redirect_uri);
    // no-referrer makes browser form POSTs send Origin: null, failing the Origin guard.
    res.set({'Referrer-Policy':'same-origin',
      // Browsers also enforce form-action on the OAuth redirect after this form submits.
      'Content-Security-Policy':`default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callback}; frame-ancestors 'none'; base-uri 'none'`});
    res.type('html').send(consentPage(config,clientName,interaction.uid,csrf));
  });
  app.get('/login/google/callback',async(req,res)=>{
    const state=typeof req.query.state==='string'?req.query.state:'';const code=typeof req.query.code==='string'?req.query.code:'';
    const login=store.get('GoogleLogin',state);const binding=cookie(req);
    if(!login||!binding||!same(login.binding,digest(binding)))return void res.sendStatus(403);
    if(!code)return void res.sendStatus(403);
    if(!store.consume('GoogleLogin',state))return void res.sendStatus(403);
    try{
      const user=await google.finish(code,login.verifier,login.nonce);
      if(user.email!==config.ownerEmail||user.sub!==currentOwner())return void res.status(403).type('html').send(authorizationError('Sign in with the configured owner account. Other Google accounts cannot authorize this connector.'));
      store.put('CompletedLogin',login.uid,{sub:user.sub,binding:login.binding},120);
      res.redirect(303,`/interaction/${login.uid}/finish`);
    }catch{res.status(403).type('html').send(authorizationError('Owner sign-in failed. Choose the configured owner account and complete Google verification.'));}
  });
  app.get('/interaction/:uid/finish',async(req,res)=>{
    const interaction=await provider.interactionDetails(req,res);
    const login=store.get('CompletedLogin',interaction.uid);const binding=cookie(req);
    if(interaction.uid!==req.params.uid||interaction.prompt.name!=='login')return void res.sendStatus(403);
    if(!login||!binding||!same(login.binding,digest(binding)))return void res.sendStatus(403);
    if(login.sub!==currentOwner())return void res.sendStatus(403);
    if(!store.consume('CompletedLogin',interaction.uid))return void res.sendStatus(403);
    res.clearCookie(loginCookie,{secure,httpOnly:true,sameSite:'lax',path:'/'});
    await provider.interactionFinished(req,res,{login:{accountId:login.sub}},{mergeWithLastSubmission:false});
  });
  app.post('/interaction/:uid/confirm',express.urlencoded({extended:false,limit:'4kb'}),async(req,res)=>{
    res.locals.failureStage='consent_session';
    const interaction=await provider.interactionDetails(req,res);
    const consent=store.get('Consent',interaction.uid);
    res.locals.failureStage='consent_validate';
    if(interaction.uid!==req.params.uid||interaction.prompt.name!=='consent')return void res.sendStatus(403);
    if(interaction.session?.accountId!==currentOwner())return void res.sendStatus(403);
    if(!same(consent?.csrf,req.body.csrf))return void res.sendStatus(403);
    if(!store.consume('Consent',interaction.uid))return void res.sendStatus(403);
    if(req.body.decision!=='allow')return void await provider.interactionFinished(req,res,{error:'access_denied'},{mergeWithLastSubmission:false});
    res.locals.failureStage='consent_grant';
    const grant=interaction.grantId?await provider.Grant.find(interaction.grantId):new provider.Grant({accountId:currentOwner(),clientId:String(interaction.params.client_id)});
    if(!grant)return void res.sendStatus(403);
    const details=interaction.prompt.details as any;
    res.locals.failureStage='consent_scopes';
    if(details.missingOIDCScope)grant.addOIDCScope(details.missingOIDCScope.join(' '));
    if(details.missingOIDCClaims)grant.addOIDCClaims(details.missingOIDCClaims);
    for(const [indicator,scopes]of Object.entries(details.missingResourceScopes??{})){
      if(indicator!==resource)return void res.sendStatus(403);grant.addResourceScope(indicator,(scopes as string[]).join(' '));
    }
    res.locals.failureStage='consent_save';
    const grantId=await grant.save();
    res.locals.failureStage='consent_finish';
    await provider.interactionFinished(req,res,{consent:{grantId}},{mergeWithLastSubmission:true});
  });
  app.use(provider.callback());
  app.use((error:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    const stages=['consent_session','consent_validate','consent_grant','consent_scopes','consent_save','consent_finish'];
    const stage=stages.includes(res.locals.failureStage)?res.locals.failureStage:'request';
    const sessionErrors:Record<string,string>={'interaction session id cookie not found':'interaction_cookie_missing',
      'interaction session not found':'interaction_expired','session not found':'session_expired','session principal changed':'session_changed'};
    const sessionError=error instanceof errors.SessionNotFound;
    const category=sessionError?(sessionErrors[error.error_description??'']??'session_missing'):error instanceof TypeError?'type_error':'internal';
    console.error(`event=request_failed stage=${stage} category=${category}`);
    if(!res.headersSent){
      if(sessionError)res.status(400).type('html').send(authorizationError('Login session unavailable. Start a new connection from your MCP client.'));
      else res.status(500).json({error:'request_failed'});
    }
  });
  return {app,provider};
}
