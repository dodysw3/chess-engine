#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef uint64_t U;
#define BIT(i) (1ULL<<(i))
#define count __builtin_popcountll
#define first __builtin_ctzll
#define FOR(i,b) for(U bits##i=(b),i;bits##i && ((i=first(bits##i)),1);bits##i&=bits##i-1)
enum {P=1,N,B,R,Q,K,MATE=30000};
typedef struct {
    U side[2], piece[7], key;
    unsigned char board[64]; // type only; a1 = 0
    int turn, rights, ep;
} Pos;
static U rays[8][64], knight[64], king[64], pawn[2][64], passed[2][64], files[8];
static U zob[2][7][64], state[1024], flip;
static int mask[64], val[]={0,100,325,340,510,990,20000};
static U random64(U *s){ *s^=*s<<13; *s^=*s>>7; return *s^=*s<<17; }
void init(void){
    U seed=762356789;
    flip=random64(&seed);
    for(int i=0;i<1024;i++) state[i]=random64(&seed);
    for(int i=0;i<64;i++){
        mask[i]=15; files[i%8]|=BIT(i);
        for(int c=0;c<2;c++) for(int t=P;t<=K;t++) zob[c][t][i]=random64(&seed);
        for(int j=0;j<64;j++){
            int x=j%8-i%8,y=j/8-i/8;
            if(abs(x*y)==2) knight[i]|=BIT(j);
            if(i!=j && abs(x)<=1 && abs(y)<=1) king[i]|=BIT(j);
            if(abs(x)==1 && abs(y)==1) pawn[y<0][i]|=BIT(j);
            if(abs(x)<=1 && y) passed[y<0][i]|=BIT(j);
            if(i!=j && (!x || !y || abs(x)==abs(y))){
                int d=!y?0:!x?1:x==y?2:3;
                rays[d+4*(j<i)][i]|=BIT(j);
            }
        }
    }
    mask[4]=12; mask[7]=14; mask[0]=13;
    mask[60]=3; mask[63]=11; mask[56]=7;
}
static inline U ray(int d,int s,U occ){
    U a=rays[d][s],b=a&occ;
    return b?a^rays[d][d<4?first(b):63-__builtin_clzll(b)]:a;
}
static inline U bishop(int s,U o){return ray(2,s,o)|ray(3,s,o)|ray(6,s,o)|ray(7,s,o);}
static inline U rook(int s,U o){return ray(0,s,o)|ray(1,s,o)|ray(4,s,o)|ray(5,s,o);}
static inline U attacks(int t,int s,U o){
    if(t==K)return king[s];
    if(t==N)return knight[s];
    return (t==R?0:bishop(s,o))|(t==B?0:rook(s,o));
}
static inline int attacked(const Pos *p,int s,int c){
    U a=p->side[c],o=a|p->side[!c];
    return (a&((pawn[!c][s]&p->piece[P])|(knight[s]&p->piece[N])|(king[s]&p->piece[K]))) ||
        (bishop(s,o)&a&(p->piece[B]|p->piece[Q])) || (rook(s,o)&a&(p->piece[R]|p->piece[Q]));
}
static inline int check(const Pos *p,int c){return attacked(p,first(p->side[c]&p->piece[K]),!c);}
static inline void toggle(Pos *p,int s,int t,int c){
    p->side[c]^=BIT(s); p->piece[t]^=BIT(s); p->board[s]^=t; p->key^=zob[c][t][s];
}
#define FROM(m) ((m)&63)
#define TO(m) (((m)>>6)&63)
#define PROM(m) ((m)>>12)
#define MOVE(a,b) ((a)|((b)<<6))
static inline int make(Pos *p,int m){
    int a=FROM(m),b=TO(m),t=p->board[a],c=p->turn;
    toggle(p,a,t,c);
    if(p->board[b]) toggle(p,b,p->board[b],!c);
    else if(t==P && b==p->ep) toggle(p,b^8,P,!c);
    if(t==K && abs(a-b)==2){
        toggle(p,b>a?a+3:a-4,R,c); toggle(p,(a+b)/2,R,c);
    }
    toggle(p,b,PROM(m)?PROM(m):t,c);
    p->rights&=mask[a]&mask[b]; p->ep=t==P && abs(a-b)==16?(a+b)/2:0;
    p->turn=!c; p->key^=flip;
    return !check(p,c);
}
static int generate(const Pos *p,int *moves,int captures){
    int n=0,c=p->turn,step=c?-8:8;
    U us=p->side[c],them=p->side[!c],o=us|them;
    FOR(i,us&p->piece[P]){
        int a=i,b=a+step;
        U targets=pawn[c][a]&(them|(p->ep?BIT(p->ep):0));
        if(!p->board[b] && (!captures || b<8 || b>=56)){
            targets|=BIT(b);
            if(a/8==(c?6:1) && !p->board[b+step]) targets|=BIT(b+step);
        }
        FOR(j,targets){
            int m=MOVE(a,j);
            if(j<8 || j>=56) for(int t=Q;t>=N;t--) moves[n++]=m|(t<<12);
            else moves[n++]=m;
        }
    }
    FOR(a,us&~p->piece[P]){
        U targets=attacks(p->board[a],a,o)&(captures?them:~us);
        FOR(b,targets) moves[n++]=MOVE(a,b);
    }
    int r=p->rights>>(2*c),a=c?60:4;
    if(!captures && (r&3) && !attacked(p,a,!c)){
        if((r&1) && !(o&(BIT(a+1)|BIT(a+2))) && !attacked(p,a+1,!c)) moves[n++]=MOVE(a,a+2);
        if((r&2) && !(o&(BIT(a-1)|BIT(a-2)|BIT(a-3))) && !attacked(p,a-1,!c)) moves[n++]=MOVE(a,a-2);
    }
    return n;
}

// Blend opening development and king shelter into endgame activity.
static int evaluate(const Pos *p){
    int mg=0,eg=0,phase=0;
    U o=p->side[0]|p->side[1];
    for(int c=0;c<2;c++){
        U us=p->side[c],them=p->side[!c],own=us&p->piece[P],enemy=them&p->piece[P];
        int k=first(us&p->piece[K]),ek=first(them&p->piece[K]);
        int pair=count(us&p->piece[B])>=2,mid=32*pair,end=48*pair,danger=0;
        U unsafe=0;
        FOR(a,enemy) unsafe|=pawn[!c][a];
        FOR(i,us){
            int s=i,t=p->board[s],f=s%8,r=(s/8)^(c?7:0);
            int dx=abs(2*f-7),dy=abs(2*r-7),center=14-dx-dy;
            int m=0,e=0;
            if(t==P){
                U adjacent=(f?files[f-1]:0)|(f<7?files[f+1]:0);
                m=5*r-2*dx+(r>=3 && dx==1?20:0); e=9*r;
                if(!(adjacent&own)){m-=14;e-=12;}
                if(files[f]&own&passed[c][s]){m-=13;e-=22;}
                if(pawn[!c][s]&own){m+=10;e+=12;}
                if(!(passed[c][s]&enemy)){
                    int bonus=(int[]){0,4,9,19,40,78,145,0}[r];
                    m+=bonus/2; e+=bonus+3*r*(abs(ek/8-s/8)-abs(k/8-s/8));
                }
            }else if(t==K){
                m=-6*center-8*r+15*count(king[s]&own)+(dx>=5?20:0); e=6*center;
            }else{
                U a=attacks(t,s,o),safe=a&~us&~unsafe;
                int mobility=count(safe)-(t==Q?12:t==R?7:t==B?6:4);
                danger+=count(a&king[ek])*(t==Q?5:t==R?3:2);
                if(unsafe&BIT(s)){m-=30;e-=25;}
                if(t==N){m+=5*center+5*mobility-32;e+=4*center+4*mobility-26;}
                if(t==B){m+=2*center+5*mobility-12;e+=2*center+4*mobility-10;}
                if(t==R){
                    if(!(files[f]&own))m+=files[f]&enemy?13:27;
                    m+=2*mobility+18*(r==6);e+=4*mobility+23*(r==6);
                }
                if(t==Q){m+=mobility-5*(r>1);e+=2*mobility+center;}
                if(t<=B && !r)m-=16;
                phase+=t==Q?4:t==R?2:1;
            }
            if(t!=K){m+=val[t];e+=val[t];}
            mid+=m;end+=e;
        }
        mg+=(c?-1:1)*(mid+(danger>24?192:danger*danger/3)); eg+=(c?-1:1)*end;
    }
    if(phase>24)phase=24;
    return 12+(p->turn?-1:1)*(mg*phase+eg*(24-phase))/24;
}

typedef struct { U key; int16_t score; uint16_t move; unsigned char depth,bound; } Entry;
typedef struct {
    Entry tt[1<<20];
    int history[2][4096], killer[100][2];
    U path[100], past[1024];
    int nodes,stop,root,ply;
    double deadline;
} Search;
size_t storage(void){return sizeof(Search);}
static double now(void){
    struct timespec t; clock_gettime(CLOCK_MONOTONIC,&t);
    return t.tv_sec+t.tv_nsec*1e-9;
}
static U hash(const Pos *p){return p->key^state[p->rights*64+p->ep];}
static int search(Search *s,const Pos *p,int depth,int alpha,int beta,int h,int allow_null){
    if(++s->nodes>=105000 || (!(s->nodes&1023) && now()>s->deadline)){
        s->stop=1; return 0;
    }
    if(h>=96)return evaluate(p);
    U key=hash(p);
    s->path[h]=key;
    if(h){
        for(int i=h-2;i>=0;i-=2)if(s->path[i]==key)return 0;
        for(int i=s->ply-1;i>=0 && i>=s->ply-80;i--)if(s->past[i]==key)return 0;
        if(!(p->piece[P]|p->piece[R]|p->piece[Q]) && count(p->piece[B]|p->piece[N])<2)return 0;
    }
    int in=check(p,p->turn),pv=beta-alpha>1;
    if(in && depth>0 && h<20)depth++;
    int q=depth<=0;
    Entry *tt=&s->tt[key&((1<<20)-1)];
    int hashmove=0;
    if(tt->key==key){
        hashmove=tt->move;
        int v=tt->score;
        if(v>29000)v-=h;
        if(v< -29000)v+=h;
        if(!pv && tt->depth>=depth && (tt->bound==0 || (tt->bound==1?v>=beta:v<=alpha)))return v;
    }
    int start=alpha,best=-MATE+h,bm=0,eval=in?-MATE:evaluate(p);
    if(!in && q){
        best=eval;
        if(best>=beta)return best;
        if(best>alpha)alpha=best;
    }
    if(!in && !q && !pv && abs(beta)<29000){
        if(depth<=6 && eval-85*depth>=beta)return eval;
        if(allow_null && depth>=3 && eval>=beta && (p->side[p->turn]&~(p->piece[P]|p->piece[K]))){
            Pos child=*p; child.turn^=1; child.key^=flip; child.ep=0;
            int v=-search(s,&child,depth-3-depth/4,-beta,1-beta,h+1,0);
            if(s->stop)return 0;
            if(v>=beta)return beta;
        }
    }
    int moves[256],order[256],n=generate(p,moves,q&&!in),legal=0,quiet=0;
    for(int i=0;i<n;i++){
        int m=moves[i],a=FROM(m),b=TO(m),victim=p->board[b];
        if(m==hashmove)order[i]=1000000;
        else if(victim || PROM(m) || (p->board[a]==P && b==p->ep))
            order[i]=100000+16*(val[victim]+val[PROM(m)])-p->board[a];
        else order[i]=m==s->killer[h][0]?50000:m==s->killer[h][1]?40000:s->history[p->turn][m];
    }
    for(int i=0;i<n;i++){
        int idx=i;
        for(int j=i+1;j<n;j++)if(order[j]>order[idx])idx=j;
        int m=moves[idx],rank=order[idx];
        moves[idx]=moves[i]; order[idx]=order[i];
        int calm=rank<100000;
        Pos child=*p;
        if(!make(&child,m))continue;
        int gives=check(&child,child.turn);
        if(!in && !gives && best> -29000){
            if(q && !PROM(m) && eval+val[p->board[TO(m)]]+200<alpha)continue;
            if(!pv && calm && depth<=4 && (quiet>=3+depth*depth || eval+100*depth+80<alpha))continue;
        }
        int d=depth-1,v;
        if(!legal || q)v=-search(s,&child,d,-beta,-alpha,h+1,1);
        else{
            // Probe late quiet moves at reduced depth, then verify improvements.
            int reduction=0;
            if(calm && !in && !gives && depth>=3 && legal>=3 && rank<40000){
                reduction=1+(legal>=7)+(depth>=6 && !pv)+(legal>=16);
                if(reduction>d-1)reduction=d-1;
            }
            v=-search(s,&child,d-reduction,-alpha-1,-alpha,h+1,1);
            if(!s->stop && reduction && v>alpha)v=-search(s,&child,d,-alpha-1,-alpha,h+1,1);
            if(!s->stop && v>alpha && v<beta)v=-search(s,&child,d,-beta,-alpha,h+1,1);
        }
        if(s->stop)return 0;
        legal++; quiet+=calm;
        if(v>best){best=v;bm=m;}
        if(v>alpha){
            alpha=v;
            if(!h)s->root=m;
            if(v>=beta){
                if(calm && !q){
                    if(s->killer[h][0]!=m){s->killer[h][1]=s->killer[h][0];s->killer[h][0]=m;}
                    int *hist=&s->history[p->turn][m];
                    *hist+=depth*depth*(16000-*hist)/4096;
                }
                break;
            }
        }
    }
    if(!legal && (in || !q))return in?-MATE+h:0;
    if(tt->key!=key || depth+2>=tt->depth){
        int score=best+(best>29000?h:best< -29000?-h:0);
        *tt=(Entry){key,score,bm,q?0:depth,best>=beta?1:best<=start?2:0};
    }
    return best;
}

static Pos position(const unsigned char *board,int turn,int rights,int ep){
    Pos p={.turn=turn,.rights=rights,.ep=ep,.key=turn?flip:0};
    for(int i=0;i<64;i++)if(board[i])toggle(&p,i,board[i]&7,board[i]>>3);
    return p;
}
int choose_move(Search *s,const unsigned char *board,int turn,int rights,int ep,int ply){
    s->deadline=now()+0.085; s->nodes=s->stop=s->root=0;
    Pos p=position(board,turn,rights,ep);
    s->ply=ply>=0 && ply<1023?ply:0;
    s->past[s->ply]=hash(&p);
    for(int c=0;c<2;c++)for(int m=0;m<4096;m++)s->history[c][m]/=2;
    int move=0,score=0;
    for(int d=1;d<=40;d++){
        int window=d>=5?32:31000;
        for(;;){
            int lo=score-window,hi=score+window;
            int v=search(s,&p,d,lo,hi,0,0);
            if(s->stop)break;
            if(v>lo && v<hi){score=v;move=s->root;break;}
            window*=2;
        }
        if(s->stop || abs(score)>29000 || s->nodes>67000)break;
    }
    if(move && make(&p,move))s->past[s->ply+1]=hash(&p);
    return move;
}
