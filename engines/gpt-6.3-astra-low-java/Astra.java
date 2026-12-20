import java.io.*;
import java.util.*;
import static java.lang.Long.*;
import static java.lang.Math.*;

public class Astra {
    static final int P=0,N=1,B=2,R=3,Q=4,K=5, MATE=30000;
    static final String pieces="PNBRQKpnbrqk";
    static final long[][] ray=new long[8][64], pawn=new long[2][64], key=new long[14][64];
    static final long[] knight=new long[64], king=new long[64], file=new long[8];
    static final int[] castleMask=new int[64], value={100,325,340,510,970,0};
    static int first(long x){return numberOfTrailingZeros(x);}
    static long bit(int s){return 1L<<s;}
    static int dist(int a,int b){return max(abs((a&7)-(b&7)),abs((a>>3)-(b>>3)));}
    static {
        Random rng=new Random(633);
        for(long[] row:key) for(int i=0;i<64;i++) row[i]=rng.nextLong();
        Arrays.fill(castleMask,15);
        for(int c=0;c<2;c++){
            int a=c*56;
            castleMask[a]^=2<<(2*c); castleMask[a+7]^=1<<(2*c); castleMask[a+4]^=3<<(2*c);
        }
        int[] delta={1,8,9,7,-1,-8,-9,-7};
        for(int s=0;s<64;s++){
            file[s&7]|=bit(s);
            for(int d=0;d<8;d++){
                int step=delta[d];
                for(int t=s+step;t>=0&&t<64&&dist(t,t-step)==1;t+=step) ray[d][s]|=bit(t);
            }
            for(int t=0;t<64;t++){
                int x=abs((s&7)-(t&7)), y=(t>>3)-(s>>3);
                if(dist(s,t)==1) king[s]|=bit(t);
                if(x*abs(y)==2) knight[s]|=bit(t);
                if(x==1&&abs(y)==1) pawn[y>0?0:1][s]|=bit(t);
            }
        }
    }
    static long line(int d,int s,long occ){
        long r=ray[d][s], blockers=r&occ;
        if(blockers==0) return r;
        return r^ray[d][d<4?first(blockers):63-numberOfLeadingZeros(blockers)];
    }
    static long slide(int d,int s,long occ){
        return line(d,s,occ)|line(d+1,s,occ)|line(d+4,s,occ)|line(d+5,s,occ);
    }
    static long attacks(int p,int s,long occ){
        return switch(p){case N->knight[s];case B->slide(2,s,occ);case R->slide(0,s,occ);
            case Q->slide(0,s,occ)|slide(2,s,occ);default->king[s];};
    }
    // a1 is bit zero. Each ply owns its board and move buffers.
    static class Board {
        long[] bb=new long[12], side=new long[2];
        long occ,hash;
        int us,rights,ep,count;
        int[] moves=new int[256], scores=new int[256];
        void toggle(int p,int s){
            bb[p]^=bit(s);side[p/6]^=bit(s);hash^=key[p][s];
        }
        long signature(){return hash^key[12][rights+16*us]^key[13][ep];}
        void load(String[] f){
            Arrays.fill(bb,0);Arrays.fill(side,0);hash=0;
            int i=0;
            for(char ch:f[0].toCharArray()){
                if(ch=='/')continue;
                if(Character.isDigit(ch)) i+=ch-'0'; else toggle(pieces.indexOf(ch),(i++)^56);
            }
            occ=side[0]|side[1];us=f[1].equals("w")?0:1;rights=0;
            for(i=0;i<4;i++) if(f[2].indexOf("KQkq".charAt(i))>=0) rights|=1<<i;
            ep=f[3].equals("-")?0:f[3].charAt(0)-'a'+8*(f[3].charAt(1)-'1');
        }
        boolean attacked(int s,int c){
            int a=6*c;
            return (pawn[c^1][s]&bb[a])!=0||(knight[s]&bb[a+N])!=0||(king[s]&bb[a+K])!=0
                ||((bb[a+B]|bb[a+Q])&slide(2,s,occ))!=0||((bb[a+R]|bb[a+Q])&slide(0,s,occ))!=0;
        }
        boolean check(){return attacked(first(bb[6*us+K]),us^1);}
        // Fields: origin, destination, mover, victim+1, promotion.
        void add(int s,int t,int p){
            int v=0;
            if((bit(t)&occ)!=0){
                int a=6*(us^1);
                while((bit(t)&bb[a+v])==0)v++;
                v++;
            }else if(p==P&&t==ep&&ep!=0)v=1;
            int m=s|(t<<6)|(p<<12)|(v<<15);
            if(p==P&&(t<8||t>=56)) for(int j=Q;j>=N;j--)moves[count++]=m|(j<<18);
            else moves[count++]=m;
        }
        void generate(boolean tactical){
            count=0;int a=us*6, step=8-16*us;
            long enemy=side[us^1];
            for(long x=bb[a];x!=0;x&=x-1){
                int s=first(x),t=s+step;
                if((occ&bit(t))==0&&(!tactical||t<8||t>=56)){
                    add(s,t,P);
                    if((s>>3)==1+us*5&&(occ&bit(t+step))==0)add(s,t+step,P);
                }
                for(long y=pawn[us][s]&(enemy|(ep==0?0:bit(ep)));y!=0;y&=y-1)add(s,first(y),P);
            }
            long targets=tactical?enemy:~side[us];
            for(int p=N;p<=K;p++)for(long x=bb[a+p];x!=0;x&=x-1){
                int s=first(x);
                for(long y=attacks(p,s,occ)&targets;y!=0;y&=y-1)add(s,first(y),p);
            }
            int h=us*56,r=rights>>(2*us);
            if(!tactical&&(r&3)!=0&&!check()){
                if((r&1)!=0&&(occ&(96L<<h))==0&&!attacked(h+5,us^1))add(h+4,h+6,K);
                if((r&2)!=0&&(occ&(14L<<h))==0&&!attacked(h+3,us^1))add(h+4,h+2,K);
            }
        }
        boolean play(Board b,int m){
            System.arraycopy(b.bb,0,bb,0,12);side[0]=b.side[0];side[1]=b.side[1];
            hash=b.hash;rights=b.rights;ep=0;us=b.us^1;occ=b.occ;
            if(m==0)return true;
            int s=m&63,t=m>>6&63,p=m>>12&7,v=m>>15&7,pr=m>>18,a=b.us*6;
            rights&=castleMask[s]&castleMask[t];
            toggle(a+p,s);toggle(a+(pr==0?p:pr),t);
            if(v!=0)toggle(us*6+v-1,p==P&&t==b.ep&&t!=0?t^8:t);
            if(p==P&&abs(t-s)==16)ep=(s+t)/2;
            if(p==K&&abs(t-s)==2){toggle(a+R,t>s?s+3:s-4);toggle(a+R,(s+t)/2);}
            occ=side[0]|side[1];return !attacked(first(bb[a+K]),us);
        }
        int evaluate(){
            int phase=0,mg=0,eg=0;
            for(int c=0;c<2;c++){
                int a=6*c,e=6-a,k=first(bb[a+K]),enemyKing=first(bb[e+K]);
                long pawns=bb[a],foes=bb[e],danger=c==0?((foes&~file[0])>>>9)|((foes&~file[7])>>>7):
                    ((foes&~file[0])<<7)|((foes&~file[7])<<9);
                int common=bitCount(bb[a+B])>=2?35:0,mid=0,end=0,pressure=0;
                for(int p=P;p<=K;p++)for(long x=bb[a+p];x!=0;x&=x-1){
                    int s=first(x),f=s&7,r=(s>>3)^(7*c),cx=abs(2*f-7),cy=abs(2*r-7),center=8-cx-cy;
                    common+=value[p];
                    if(p==P){
                        long adj=(f>0?file[f-1]:0)|(f<7?file[f+1]:0);
                        long front=c==0?(-1L<<(s+8-f)):((1L<<(s-f))-1);
                        if((pawns&adj)==0)common-=14;
                        if((pawns&file[f]&front)!=0)common-=15;
                        if((pawns&pawn[1-c][s])!=0)common+=10;
                        if((foes&(adj|file[f])&front)==0){
                            mid+=r*r; end+=r*r*4+5*(dist(s,enemyKing)-dist(s,k));
                        }
                        mid+=center*2+(f>=2&&f<=5?min(r,4)*6:0);end+=r*5;
                    }else if(p==K){
                        end+=center*6;
                        mid+=cx*5-r*11+bitCount(king[s]&pawns)*13;
                    }else{
                        long hits=attacks(p,s,occ),safe=hits&~side[c]&~danger;
                        int mobility=bitCount(safe);
                        if((danger&bit(s))!=0)common-=32;
                        pressure+=bitCount(hits&king[enemyKing])*(p==Q?5:3);
                        if(p<=B){
                            phase++;common+=(p==N?6:3)*center+(mobility-4)*5;
                            if(r==0)mid-=13;
                        }else if(p==R){
                            phase+=2;common+=(mobility-6)*3;
                            if((file[f]&pawns)==0)mid+=(file[f]&foes)==0?24:13;
                            if(r==6)common+=18;
                        }else{phase+=4;common+=mobility-10;mid-=r*2;}
                    }
                }
                int sign=c==us?1:-1;
                mg+=sign*(common+mid+min(160,pressure*pressure/4));eg+=sign*(common+end);
            }
            phase=min(phase,24);return 12+(mg*phase+eg*(24-phase))/24;
        }
    }

    static final int SIZE=1<<19;
    final long[] hashes=new long[SIZE], path=new long[100];
    final int[] best=new int[SIZE],score=new int[SIZE],depth=new int[SIZE],bound=new int[SIZE];
    final Board[] stack=new Board[100];
    final int[][] history=new int[2][4096],killer=new int[100][2];
    final Set<Long> previous=new HashSet<>();
    int nodes,limit,rootMove;
    long deadline;
    static class End extends RuntimeException {}
    int search(int d,int alpha,int beta,int ply,boolean allowNull){
        if(++nodes>limit||((nodes&511)==0&&System.nanoTime()>deadline))throw new End();
        Board b=stack[ply];
        if(ply>=94)return b.evaluate();
        long hash=path[ply]=b.signature();
        if(ply>0){
            for(int i=ply-2;i>=0;i-=2)if(path[i]==hash)return 0;
            if(ply<=4&&previous.contains(hash))return 0;
            if((b.bb[P]|b.bb[6]|b.bb[R]|b.bb[9]|b.bb[Q]|b.bb[10])==0&&bitCount(b.occ)<=3)return 0;
        }
        boolean check=b.check(),pv=beta-alpha>1;
        if(check&&d>=0)d++;
        boolean q=d<=0;
        int idx=(int)hash&(SIZE-1),tt=0,orig=alpha;
        if(hashes[idx]==hash){
            tt=best[idx];int val=score[idx];
            if(!pv&&depth[idx]>=max(d,0)&&abs(val)<29000&&
                (bound[idx]==0||(bound[idx]==1?val>=beta:val<=alpha)))return val;
        }
        Board child=stack[ply+1];
        int eval=check?-MATE:b.evaluate(),high=-32000,choice=0;
        if(q&&!check){
            high=eval;if(eval>=beta)return eval;alpha=max(alpha,eval);
        }else if(!pv&&!check&&abs(beta)<29000){
            if(d<=6&&eval-85*d>=beta)return eval;
            if(d>=3&&allowNull&&eval>=beta&&bitCount(b.side[b.us]^b.bb[b.us*6])>1){
                child.play(b,0);
                int v=-search(d-3-d/4,-beta,1-beta,ply+1,false);
                if(v>=beta)return beta;
            }
        }
        b.generate(q&&!check);
        int[] moves=b.moves,order=b.scores,hist=history[b.us],kill=killer[ply];
        for(int i=0;i<b.count;i++){
            int m=moves[i],v=m>>15&7,p=m>>12&7;
            order[i]=m==tt?2000000:m>>15!=0?1000000+(v==0?0:value[v-1]*10)-value[p]+value[m>>18]*10:
                m==kill[0]?900000:m==kill[1]?800000:hist[m&4095];
        }
        int legal=0;
        for(int i=0;i<b.count;i++){
            int j=i;for(int z=i+1;z<b.count;z++)if(order[z]>order[j])j=z;
            int m=moves[j];moves[j]=moves[i];moves[i]=m;order[j]=order[i];
            if(!child.play(b,m))continue;
            boolean quiet=m>>15==0;
            if(legal>0&&!pv&&!check&&quiet&&d<=3&&legal>=4+d*d&&!child.check())continue;
            if(q&&!check&&m>>18==0&&eval+value[(m>>15&7)-1]+180<alpha&&!child.check())continue;
            int v;
            if(++legal==1)v=-search(d-1,-beta,-alpha,ply+1,true);
            else{
                int red=0;
                if(d>=3&&legal>=4&&quiet&&!check&&!child.check())red=1+(legal>9&&d>=5?1:0)+(!pv&&legal>6?1:0);
                v=-search(d-1-red,-alpha-1,-alpha,ply+1,true);
                if(red>0&&v>alpha)v=-search(d-1,-alpha-1,-alpha,ply+1,true);
                if(v>alpha&&v<beta)v=-search(d-1,-beta,-alpha,ply+1,true);
            }
            if(v>high){high=v;choice=m;if(ply==0)rootMove=m;}
            alpha=max(alpha,v);
            if(alpha>=beta){
                if(quiet){
                    if(kill[0]!=m){kill[1]=kill[0];kill[0]=m;}
                    int h=m&4095;hist[h]+=d*d*(16384-hist[h])/16384;
                }
                break;
            }
        }
        if(legal==0&&(!q||check))return check?ply-MATE:0;
        if(!q||hashes[idx]!=hash||depth[idx]==0){
            hashes[idx]=hash;best[idx]=choice;score[idx]=high;depth[idx]=max(0,d);
            bound[idx]=high>=beta?1:high<=orig?-1:0;
        }
        return high;
    }
    static String square(int s){return ""+(char)('a'+(s&7))+(char)('1'+(s>>3));}
    String choose(String[] f){
        Board root=stack[0];root.load(f);nodes=0;limit=Integer.parseInt(f[4]);
        for(int[] row:history)for(int i=0;i<4096;i++)row[i]/=2;
        deadline=System.nanoTime()+600_000_000L;
        int result=0,eval=0;
        try{
            for(int d=1;d<=40;d++){
                int window=d>=5?35:32000;
                while(true){
                    int lo=max(-32000,eval-window),hi=min(32000,eval+window);
                    int v=search(d,lo,hi,0,true);
                    if(v>lo&&v<hi){eval=v;result=rootMove;break;}
                    window*=3;
                }
                if(abs(eval)>29000)break;
            }
        }catch(End done){}
        if(result==0)result=rootMove;
        previous.add(root.signature());stack[1].play(root,result);previous.add(stack[1].signature());
        return square(result&63)+square(result>>6&63)+(result>>18==0?"":"pnbrq".charAt(result>>18));
    }
    public static void main(String[] args)throws IOException{
        Astra a=new Astra();for(int i=0;i<a.stack.length;i++)a.stack[i]=new Board();
        BufferedReader in=new BufferedReader(new InputStreamReader(System.in));
        System.out.println("ready");
        for(String line;(line=in.readLine())!=null;)System.out.println(a.choose(line.split(" +")));
    }
}
