import { createInterface } from 'node:readline'

type Request = {fen:string, turn:string, legal_moves:string[], ply:number}
// 0x88, a1=0. White pieces are positive. Moves pack source, target, promotion.
const P=1,N=2,B=3,R=4,Q=5,K=6, names=' PNBRQK', files='abcdefgh'
const diag=[15,17,-15,-17], straight=[1,-1,16,-16], rays=[...diag,...straight]
const dirs=[[],[],[14,18,31,33,-14,-18,-31,-33],diag,straight,rays,rays]
const val=[0,100,325,340,510,960,20000], phase=[0,0,1,1,2,4,0]
let seed=1234567
function rand(){seed^=seed<<13;seed^=seed>>>17;return seed^=seed<<5}
const keys=Int32Array.from({length:4096},rand), locks=Int32Array.from({length:4096},rand)
const rights=new Int32Array(128).fill(15)
for(const [s,r] of [[0,2],[4,3],[7,1],[112,8],[116,12],[119,4]]) rights[s]^=r
class Position {
    b=new Int8Array(128); side=1; wk=0; bk=0; ep=-1; castle=0; hash=0; lock=0
    moves=new Int32Array(256); scores=new Int32Array(256); count=0
    killer=0; second=0; best=0
    toggle(i:number){this.hash^=keys[i];this.lock^=locks[i]}
    put(s:number,p:number){
        if(this.b[s]) this.toggle((this.b[s]+6)*128+s)
        this.b[s]=p
        if(p) this.toggle((p+6)*128+s)
        if(p===K)this.wk=s
        if(p===-K)this.bk=s
    }
    state(){this.toggle(1800+this.castle);this.toggle(1900+this.ep);if(this.side<0)this.toggle(2100)}
    play(a:Position,m:number){
        this.b.set(a.b);this.wk=a.wk;this.bk=a.bk;this.side=a.side
        this.ep=a.ep;this.castle=a.castle;this.hash=a.hash;this.lock=a.lock
        this.state();this.ep=-1;this.side=-a.side
        if(m){
            const f=m&127,t=m>>7&127,p=this.b[f],d=t-f
            this.castle&=rights[f]&rights[t]
            if(Math.abs(p)===P){
                if(t===a.ep)this.put(t-a.side*16,0)
                if(Math.abs(d)===32)this.ep=(f+t)>>1
            }else if(Math.abs(p)===K && Math.abs(d)===2){
                this.put(f+(d>0?3:-4),0);this.put(f+d/2,a.side*R)
            }
            this.put(f,0);this.put(t,m>>14?(m>>14)*a.side:p)
        }
        this.state()
    }
    attacked(s:number,c:number){
        const b=this.b,u=s-16*c
        if(b[u-1]===c||b[u+1]===c)return true
        for(const d of dirs[N])if(b[s+d]===c*N)return true
        for(let i=0;i<8;i++){
            const d=rays[i];let t=s+d
            if(b[t]===K*c)return true
            while(!(t&136)&&!b[t])t+=d
            if(b[t]===Q*c||b[t]===(i<4?B:R)*c)return true
        }
        return false
    }
    check(c=this.side){return this.attacked(c>0?this.wk:this.bk,-c)}
    add(f:number,t:number,p=0){this.moves[this.count++]=f|(t<<7)|(p<<14)}
    pawn(f:number,t:number){
        if(t<8||t>=112){for(let p=Q;p>=N;p--)this.add(f,t,p)}else this.add(f,t)
    }
    generate(tactical:boolean){
        const c=this.side,b=this.b;this.count=0
        for(let f=0;f<120;f++){
            if(f&8){f+=7;continue}
            const p=b[f]*c;if(p<=0)continue
            if(p===P){
                const t=f+c*16
                if(!b[t]&&(!tactical||t<8||t>=112)){
                    this.pawn(f,t)
                    if((f>>4)===(c>0?1:6)&&!b[t+c*16])this.add(f,t+c*16)
                }
                for(let u=t-1;u<=t+1;u+=2)if(!(u&136)&&(b[u]*c<0||u===this.ep))this.pawn(f,u)
            }else{
                for(const d of dirs[p])for(let t=f+d;!(t&136);t+=d){
                    if(b[t]){if(b[t]*c<0)this.add(f,t);break}
                    if(!tactical)this.add(f,t)
                    if(p===N||p===K)break
                }
                if(p===K&&!tactical&&this.castle){
                    const r=this.castle>>(c>0?0:2)
                    if((r&3)&&f===(c>0?4:116)&&!this.check()){
                        if((r&1)&&b[f+3]===c*R&&!b[f+1]&&!b[f+2]&&!this.attacked(f+1,-c))this.add(f,f+2)
                        if((r&2)&&b[f-4]===c*R&&!b[f-1]&&!b[f-2]&&!b[f-3]&&!this.attacked(f-1,-c))this.add(f,f-2)
                    }
                }
            }
        }
    }
}
const stack=Array.from({length:100},()=>new Position())
const pawns=new Int32Array(20), passed=[0,0,8,18,36,68,125,0]
function evaluate(a:Position){
    let mg=0,eg=0,ph=0,wb=0,bb=0,np=0
    const b=a.b;pawns.fill(0)
    for(let s=0;s<120;s++)if(Math.abs(b[s])===P){pawns[(b[s]>0?1:11)+(s&7)]++;np++}
    for(let s=0;s<120;s++){
        if(!b[s])continue
        const c=b[s]>0?1:-1,p=b[s]*c,x=s&7,y=c>0?s>>4:7-(s>>4),i=x+(c>0?1:11)
        const dx=Math.abs(2*x-7),dy=Math.abs(2*y-7),center=8-dx-dy
        let mid=val[p],end=mid;ph+=phase[p]
        if(p===P){
            mid+=y*5-dx*2+(dx<=1&&y>=3?19:0);end+=y*7
            if(pawns[i]>1){mid-=12;end-=18}
            if(!pawns[i-1]&&!pawns[i+1]){mid-=14;end-=12}
            if(b[s-16*c-1]===c||b[s-16*c+1]===c){mid+=14;end+=10}
            let free=true
            for(let t=s+16*c;!(t&136);t+=16*c)if(b[t]===-c||b[t-1]===-c||b[t+1]===-c){free=false;break}
            if(free){mid+=passed[y]>>1;end+=passed[y]+Math.abs(((c>0?a.bk:a.wk)&7)-x)*y}
        }else if(p===K){
            mid+=dx*5-y*14;end+=center*6
            for(let t=s+16*c-1;t<=s+16*c+1;t++)if(b[t]===c)mid+=14
        }else{
            let mobility=0,pressure=0
            const k=c>0?a.bk:a.wk
            for(const d of dirs[p])for(let t=s+d;!(t&136);t+=d){
                if(b[t]*c>=0&&b[t])break
                if(Math.abs((t&7)-(k&7))<=1&&Math.abs((t>>4)-(k>>4))<=1)pressure++
                mobility++;if(b[t]||p===N)break
            }
            mid+=pressure*(p===Q?11:8)
            if(p===N){mid+=center*5+mobility*4-16;end+=center*4+mobility*3-19}
            if(p===B){mid+=mobility*5-23+center*2;end+=mobility*4-19;if(c>0)wb++;else bb++}
            if(p===R){mid+=mobility*2-10+(!pawns[i]?(!pawns[i+10*c]?26:14):0);end+=mobility*3-10;if(y===6){mid+=18;end+=24}}
            if(p===Q){mid+=mobility-9-y*2;end+=center*2+mobility*2-16}
            if(b[s+16*c-1]===-c||b[s+16*c+1]===-c){mid-=42;end-=35}
        }
        mg+=c*mid;eg+=c*end
    }
    if(!np&&ph<=1)return 0
    ph=Math.min(ph,24)
    return 12+a.side*((mg*ph+eg*(24-ph))/24+(wb>=2?36:0)-(bb>=2?36:0)|0)
}

const size=1<<19, tag=new Int32Array(size), move=new Int32Array(size), score=new Int16Array(size)
const depth=new Int8Array(size), bound=new Int8Array(size), history=new Int32Array(32768)
const seen=new Set<number>(), legal=new Map<number,string>(), stop=Symbol()
let nodes=0,deadline=0,limit=0
const MATE=30000
function search(h:number,d:number,alpha:number,beta:number,allowNull=true):number{
    if(++nodes>limit||(!(nodes&511)&&Date.now()>deadline))throw stop
    const a=stack[h],child=stack[h+1],c=a.side,b=a.b
    if(h>=90)return evaluate(a)
    if(h){
        for(let j=h-4;j>=0;j-=2)if(stack[j].lock===a.lock)return 0
        if(h<=4&&seen.has(a.lock))return 0
    }
    const check=a.check(),pv=beta-alpha>1,initial=alpha
    if(check&&h<16)d++
    const q=d<=0,idx=a.hash&(size-1),hit=tag[idx]===a.lock&&bound[idx]!==0,tt=hit?move[idx]:0
    if(hit&&!pv&&depth[idx]>=Math.max(d,0)){
        let v=score[idx];if(v>29000)v-=h;if(v< -29000)v+=h
        if(bound[idx]===1||(bound[idx]===2?v>=beta:v<=alpha))return v
    }
    let best=-32000,bm=0,n=0,ev=0
    if(!check&&(q||!pv)){
        ev=evaluate(a)
        if(q){best=ev;if(ev>=beta)return ev;alpha=Math.max(alpha,ev)}
        else if(Math.abs(beta)<28000){
            if(d<=3&&ev-95*d>=beta)return ev
            if(d>=3&&allowNull&&ev>=beta){
                for(let s=0;s<120;s++)if(b[s]*c>P&&b[s]*c<K){
                    child.play(a,0)
                    const v=-search(h+1,d-3-Math.floor(d/4),-beta,1-beta,false)
                    if(v>=beta)return beta
                    break
                }
            }
        }
    }
    a.generate(q&&!check)
    const off=c>0?0:16384
    for(let i=0;i<a.count;i++){
        const m=a.moves[i],f=m&127,t=m>>7&127,p=Math.abs(b[f]),victim=Math.abs(b[t])||(p===P&&t===a.ep?1:0)
        a.scores[i]=m===tt?2000000:victim||m>>14?1000000+val[victim]*16+val[m>>14]-val[p]:m===a.killer?900000:m===a.second?800000:history[off+m]
    }
    for(let i=0;i<a.count;i++){
        let k=i
        for(let j=i+1;j<a.count;j++)if(a.scores[j]>a.scores[k])k=j
        const m=a.moves[k],t=m>>7&127,f=m&127
        a.moves[k]=a.moves[i];a.scores[k]=a.scores[i]
        if(!h&&!legal.has(m))continue
        const quiet=!b[t]&&!(m>>14)&&!(t===a.ep&&Math.abs(b[f])===P)
        child.play(a,m);if(child.check(c))continue
        const gives=child.check()
        if(!pv&&!check&&!gives&&best> -28000){
            if(q&&!(m>>14)&&ev+val[Math.abs(b[t])]+200<alpha)continue
            if(!q&&quiet&&d<=3&&n>0&&(ev+110*d<alpha||n>4+d*d*2))continue
        }
        let v:number
        if(!n||q)v=-search(h+1,d-1,-beta,-alpha)
        else{
            const reduction=quiet&&!check&&!gives&&d>=3&&n>=3&&m!==a.killer?1+Number(n>=9&&d>=5):0
            v=-search(h+1,d-1-reduction,-alpha-1,-alpha)
            if(reduction&&v>alpha)v=-search(h+1,d-1,-alpha-1,-alpha)
            if(v>alpha&&v<beta)v=-search(h+1,d-1,-beta,-alpha)
        }
        n++
        if(v>best){best=v;bm=m}
        if(v>alpha){
            alpha=v
            if(v>=beta){
                if(quiet&&!q){
                    if(m!==a.killer){a.second=a.killer;a.killer=m}
                    history[off+m]=Math.min(700000,history[off+m]+d*d)
                }
                break
            }
        }
    }
    if(!n&&(check||!q))return check?h-MATE:0
    a.best=bm
    if(!q||!hit||depth[idx]===0){
        tag[idx]=a.lock;move[idx]=bm;depth[idx]=Math.max(0,d)
        score[idx]=best>29000?best+h:best< -29000?best-h:best
        bound[idx]=best>=beta?2:best<=initial?3:1
    }
    return best
}
function square(s:string){return files.indexOf(s[0])+16*(Number(s[1])-1)}
function matches(a:Position,m:number,san:string){
    const f=m&127,t=m>>7&127,p=Math.abs(a.b[f]),s=san.replace(/[+#]/g,'').replaceAll('0','O')
    if(p===K&&Math.abs(t-f)===2)return s===(t>f?'O-O':'O-O-O')
    const r=/^([KQRBN]?)([a-h]?)([1-8]?)x?([a-h][1-8])(?:=([QRBN]))?$/.exec(s)
    return r&&names[p]===(r[1]||'P')&&(!r[2]||files[f&7]===r[2])&&(!r[3]||(f>>4)+1===Number(r[3]))&&t===square(r[4])&&(m>>14)===names.indexOf(r[5]||' ')
}
// Short repertoire indexed by position, so transpositions work for either color.
const book=new Map<number,string>()
const start='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'
function buildBook(root:Position){
    for(const line of [
        'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3',
        'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 Be3 Bg7 c4',
        'e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3',
        'e4 c5 c3 Nf6 e5 Nd5 d4 cxd4 Nf3 Nc6',
        'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3',
        'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4',
        'e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3',
        'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2',
        'e4 d5 exd5 Qxd5 Nc3', 'e4 d6 d4 Nf6 Nc3 g6 f4',
        'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5',
        'd4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O',
        'd4 Nf6 Nf3 d5 Bf4 c5 e3 Nc6',
        'c4 e5 Nc3 Nf6 g3 d5', 'Nf3 d5 d4 Nf6 c4 e6'
    ]){
        let a=root
        for(const san of line.split(' ')){
            a.generate(false)
            const m=a.moves.subarray(0,a.count).find(m=>matches(a,m,san))
            if(!m)break
            if(!book.has(a.lock))book.set(a.lock,san)
            const next=new Position();next.play(a,m);a=next
        }
    }
}
let calls=0
function choose(req:Request){
    const [board,,castle,ep]=req.fen.split(' '),a=stack[0]=new Position()
    let s=112
    for(const ch of board){
        if(ch==='/')s-=24
        else if(+ch)s+=Number(ch)
        else a.put(s++,names.indexOf(ch.toUpperCase())*(ch===ch.toUpperCase()?1:-1))
    }
    a.side=req.turn==='white'?1:-1
    for(let j=0;j<4;j++)if(castle?.includes('KQkq'[j]))a.castle|=1<<j
    if(ep&&ep!=='-')a.ep=square(ep)
    a.state();a.generate(false);legal.clear()
    for(let i=0;i<a.count;i++){
        const m=a.moves[i];stack[1].play(a,m);if(stack[1].check(a.side))continue
        const san=req.legal_moves.find(x=>matches(a,m,x));if(san)legal.set(m,san)
    }
    if(!book.size){
        const root=new Position();root.castle=15
        for(let x=0;x<8;x++){
            const piece=names.indexOf(start[x].toUpperCase())
            root.put(x,piece);root.put(112+x,-piece);root.put(16+x,P);root.put(96+x,-P)
        }
        root.state();buildBook(root)
    }
    const opening=book.get(a.lock)
    let result=legal.keys().next().value || 0
    nodes=0;limit=calls++<2?3000:18000;deadline=Date.now()+350
    for(let i=0;i<history.length;i++)history[i]>>=1
    try{
        for(let d=1;d<=32&&legal.size>1&&!opening;d++){
            const v=search(0,d,-32000,32000)
            result=a.best
            if(v>29000||nodes>limit*.65)break
        }
    }catch(e){if(e!==stop)throw e}
    if(opening)for(const [m,san] of legal)if(san===opening)result=m
    seen.add(a.lock);stack[1].play(a,result);seen.add(stack[1].lock)
    return legal.get(result)||req.legal_moves[0]
}
createInterface({input:process.stdin}).on('line',line=>{
    const req:Request=JSON.parse(line)
    console.log(JSON.stringify({type:'move',san:choose(req)}))
})
