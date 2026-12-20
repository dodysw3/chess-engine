#include <algorithm>
#include <chrono>
#include <cstring>
#include <sstream>
#include <string>
#include <vector>
using namespace std;
using U = unsigned long long;
using Clock = chrono::steady_clock;
constexpr int P=1,N=2,B=3,R=4,Q=5,K=6,MATE=30000;
constexpr int val[]={0,100,325,340,510,970,20000};
U bit(int s){return 1ULL<<s;}
int first(U x){return __builtin_ctzll(x);}
int pop(U& x){int s=first(x); x&=x-1; return s;}
int countBits(U x){return __builtin_popcountll(x);}
int file(int s){return s&7;}
int rankOf(int s){return s>>3;}
int dist(int s,int t){return max(abs(file(s)-file(t)),abs(rankOf(s)-rankOf(t)));}
struct Tables {
    U rays[8][64]{}, knight[64]{}, king[64]{}, pawn[2][64]{}, passed[2][64]{}, files[8]{}, adjacent[8]{}, z[16][64]{};
    int rights[64];
    Tables(){
        U seed=7138761;
        for(auto& row:z) for(U& x:row){seed^=seed<<13; seed^=seed>>7; seed^=seed<<17; x=seed*0x9e3779b97f4a7c15ULL;}
        for(int s=0;s<64;s++){
            rights[s]=15; files[file(s)]|=bit(s);
            for(int t=0;t<64;t++){
                int x=abs(file(s)-file(t)), y=rankOf(t)-rankOf(s);
                if(dist(s,t)==1) king[s]|=bit(t);
                if(x*abs(y)==2) knight[s]|=bit(t);
                if(x==1) adjacent[file(s)]|=bit(t);
                if(x==1 && abs(y)==1) pawn[y<0][s]|=bit(t);
                if(x<=1 && y) passed[y<0][s]|=bit(t);
            }
            int delta[]={1,8,7,9,-1,-8,-7,-9};
            for(int i=0;i<8;i++) for(int d=delta[i],t=s+d;t>=0&&t<64&&dist(t,t-d)==1;t+=d) rays[i][s]|=bit(t);
        }
        rights[4]=12; rights[60]=3; rights[0]=13; rights[7]=14; rights[56]=7; rights[63]=11;
    }
} const T;
U ray(int i,int s,U occ){
    U r=T.rays[i][s], b=r&occ;
    return b?r^T.rays[i][i<4?first(b):63-__builtin_clzll(b)]:r;
}
U attacks(int p,int s,U o){
    if(p==N) return T.knight[s];
    if(p==K) return T.king[s];
    U a=0;
    if(p!=B) a=ray(0,s,o)|ray(1,s,o)|ray(4,s,o)|ray(5,s,o);
    if(p!=R) a|=ray(2,s,o)|ray(3,s,o)|ray(6,s,o)|ray(7,s,o);
    return a;
}
int moveCode(int a,int b,int prom=0){return a|(b<<6)|(prom<<12);}
int dest(int m){return (m>>6)&63;}
struct Board {
    U side[2]{}, piece[7]{}, hash=0;
    unsigned char at[64]{};
    int us=0, castle=0, ep=0;
    U all()const{return side[0]|side[1];}
    U own(int c,int p)const{return side[c]&piece[p];}
    int king(int c)const{return first(own(c,K));}
    U key()const{return hash^T.z[0][castle+16*us]^T.z[7][ep];}
    void toggle(int c,int p,int s){
        side[c]^=bit(s); piece[p]^=bit(s); at[s]^=p; hash^=T.z[p+8*c][s];
    }
    Board(const char* fen){
        istringstream in(fen); string board,color,rights,target;
        in>>board>>color>>rights>>target;
        int s=56;
        for(char ch:board){
            if(ch=='/') s-=16;
            else if(isdigit(ch)) s+=ch-'0';
            else toggle(!!islower(ch),string(" PNBRQK").find(toupper(ch)),s++);
        }
        us=color[0]=='b';
        for(int i=0;i<4;i++) if(rights.find("KQkq"[i])!=string::npos) castle|=1<<i;
        if(target.size()==2) ep=target[0]-'a'+8*(target[1]-'1');
    }
    bool hit(int s,int c)const{
        return (T.pawn[1-c][s]&own(c,P)) || (T.knight[s]&own(c,N)) || (T.king[s]&own(c,K)) ||
            (attacks(B,s,all())&side[c]&(piece[B]|piece[Q])) || (attacks(R,s,all())&side[c]&(piece[R]|piece[Q]));
    }
    bool check()const{return hit(king(us),1-us);}
    bool play(int m){
        int a=m&63,b=dest(m),p=at[a],c=us;
        us^=1;
        if(at[b]) toggle(us,at[b],b);
        else if(p==P && b==ep) toggle(us,P,b^8);
        toggle(c,p,a); toggle(c,m>>12?m>>12:p,b);
        if(p==K && abs(a-b)==2){toggle(c,R,b>a?a+3:a-4); toggle(c,R,(a+b)/2);}
        castle&=T.rights[a]&T.rights[b]; ep=p==P&&abs(a-b)==16?(a+b)/2:0;
        return !hit(king(c),us);
    }
    int generate(int* list,bool noisy)const{
        int n=0,step=us?-8:8;
        U o=all(),enemy=side[1-us],pawns=own(us,P);
        while(pawns){
            int a=pop(pawns),b=a+step;
            U targets=T.pawn[us][a]&(enemy|(ep?bit(ep):0));
            if(!at[b]){
                if(!noisy || b<8 || b>=56) targets|=bit(b);
                if(!noisy && rankOf(a)==(us?6:1) && !at[b+step]) targets|=bit(b+step);
            }
            while(targets){
                b=pop(targets);
                if(b<8||b>=56) for(int p=Q;p>=N;p--) list[n++]=moveCode(a,b,p);
                else list[n++]=moveCode(a,b);
            }
        }
        U rest=side[us]&~piece[P];
        while(rest){
            int a=pop(rest); U targets=attacks(at[a],a,o)&(noisy?enemy:~side[us]);
            while(targets) list[n++]=moveCode(a,pop(targets));
        }
        int r=castle>>(2*us),k=4+56*us;
        if(!noisy && (r&3) && king(us)==k && !check()){
            if((r&1) && (own(us,R)&bit(k+3)) && !at[k+1]&&!at[k+2]&&!hit(k+1,1-us)) list[n++]=moveCode(k,k+2);
            if((r&2) && (own(us,R)&bit(k-4)) && !at[k-1]&&!at[k-2]&&!at[k-3]&&!hit(k-1,1-us)) list[n++]=moveCode(k,k-2);
        }
        return n;
    }
};

// Blend activity and king safety into pawn races and king centralization.
int evaluate(const Board& b){
    int phase=min(24,countBits(b.piece[N]|b.piece[B])+2*countBits(b.piece[R])+4*countBits(b.piece[Q]));
    int mg=0,eg=0;
    U pressure[2]{};
    for(int c:{0,1}){
        U pawns=b.own(c,P);
        while(pawns) pressure[c]|=T.pawn[c][pop(pawns)];
    }
    for(int c:{0,1}){
        int mid=0,end=0,k=b.king(c),opp=b.king(1-c),danger=0;
        U pawns=b.own(c,P), enemy=b.own(1-c,P), men=b.side[c];
        if(countBits(b.own(c,B))>=2){mid+=32;end+=48;}
        while(men){
            int s=pop(men),p=b.at[s],x=file(s),y=rankOf(s)^(7*c);
            int center=14-abs(2*x-7)-abs(2*y-7);
            U f=T.files[x];
            if(p==K){
                mid+=((x<=2||x>=6)?28:0)-y*16-center*2;
                mid+=14*countBits(T.king[k]&pawns);
                end+=center*6;
                continue;
            }
            mid+=val[p]; end+=val[p];
            if(p==P){
                mid+=center*2+((x==3||x==4)?min(3,y)*10-21:0);
                end+=y*6;
                if(!(pawns&T.adjacent[x])){mid-=14;end-=13;}
                if(countBits(pawns&f)>1){mid-=10;end-=16;}
                if(bit(s)&pressure[c]){mid+=10;end+=9;}
                if(!(T.passed[c][s]&enemy) && !(T.passed[c][s]&pawns&f)){
                    constexpr int bonus[]={0,4,9,19,38,76,145};
                    mid+=bonus[y]/2; end+=bonus[y]+(dist(s,opp)-dist(s,k))*y*2;
                }
                continue;
            }
            U reach=attacks(p,s,b.all());
            int mob=countBits(reach&~b.side[c]&~pressure[1-c]);
            int hits=countBits(reach&T.king[opp]);
            danger+=hits*(p==Q?5:p==R?3:2);
            if(pressure[1-c]&bit(s)){mid-=48;end-=37;}
            if(pressure[c]&bit(s)){mid+=9;end+=6;}
            if(p==N){mid+=center*5+mob*4-55;end+=center*4+mob*3-52;}
            if(p==B){mid+=mob*5-25+center-y%2;end+=mob*4-21;}
            if(p==R){mid+=mob*2-10+(!(f&pawns)?(f&enemy?16:29):0);end+=mob*4-20;}
            if(p==Q){mid+=mob-10;end+=mob*2-16;}
            if((p==N||p==B)&&!y) mid-=16;
            if((p==R||p==Q)&&y==6){mid+=15;end+=22;}
        }
        mid+=min(240,danger*danger/2+danger*2);
        mg+=c?-mid:mid; eg+=c?-end:end;
    }
    return 12+(b.us?-1:1)*(mg*phase+eg*(24-phase))/24;
}

struct Entry {U key; int move; short score; signed char depth,flag;};
struct Search {
    vector<Entry> table=vector<Entry>(1<<20);
    int history[2][4096]{},killer[128]{},nodes,rootMove;
    U path[128];
    vector<U> game;
    Clock::time_point deadline;
    struct Stop{};
    int search(const Board& b,int depth,int alpha,int beta,int ply,bool allowNull=true){
        if(++nodes>=85000 || (!(nodes&1023)&&Clock::now()>deadline)) throw Stop{};
        if(ply>=110) return evaluate(b);
        U key=b.key(); path[ply]=key;
        if(ply){
            for(int i=ply-2;i>=0;i-=2) if(path[i]==key) return 0;
            if(ply<=5 && find(game.begin(),game.end(),key)!=game.end()) return 0;
            if(!(b.piece[P]|b.piece[R]|b.piece[Q]) && countBits(b.all())<=3) return 0;
        }
        bool check=b.check(),pv=beta-alpha>1;
        if(check && depth>=0) ++depth;
        bool q=depth<=0;
        Entry& slot=table[key&(table.size()-1)];
        int hashMove=0;
        if(slot.key==key){
            hashMove=slot.move;
            int v=slot.score;
            if(abs(v)>29000) v+=v>0?-ply:ply;
            if(!pv && slot.depth>=max(depth,0) && (slot.flag==0 || (slot.flag==1?v>=beta:v<=alpha))) return v;
        }
        int orig=alpha,best=-32000,bestMove=0,staticScore=check?-32000:evaluate(b);
        if(!check && q){
            best=staticScore;
            if(best>=beta) return best;
            alpha=max(alpha,best);
        }
        if(!check&&!pv&&!q&&abs(beta)<28000){
            if(depth<=6 && staticScore-85*depth>=beta) return staticScore;
            if(allowNull && depth>=3 && staticScore>=beta && (b.side[b.us]&~(b.piece[P]|b.piece[K]))){
                Board child=b; child.ep=0;child.us^=1;
                int v=-search(child,depth-3-depth/4,-beta,1-beta,ply+1,false);
                if(v>=beta) return beta;
            }
        }
        int moves[256],scores[256],n=b.generate(moves,q&&!check),legal=0;
        for(int i=0;i<n;i++){
            int m=moves[i],p=b.at[m&63],victim=b.at[dest(m)];
            if(p==P && dest(m)==b.ep) victim=P;
            scores[i]=m==hashMove?2000000:victim||m>>12?1000000+val[victim]*16+val[m>>12]*12-val[p]:m==killer[ply]?500000:history[b.us][m];
        }
        for(int i=0;i<n;i++){
            int j=max_element(scores+i,scores+n)-scores;
            swap(moves[i],moves[j]);swap(scores[i],scores[j]);
            int m=moves[i],to=dest(m),victim=b.at[to];
            bool quiet=!victim && !(m>>12) && !(to==b.ep&&b.at[m&63]==P);
            Board child=b;
            if(!child.play(m)) continue;
            bool givesCheck=child.check();
            if(!check&&!givesCheck && legal && !pv && quiet && depth<=3 && legal>3+depth*depth) break;
            if(!check&&!givesCheck && q && victim && !(m>>12) && staticScore+val[victim]+170<alpha) continue;
            ++legal;
            int d=depth-1,v;
            if(legal==1||q) v=-search(child,d,-beta,-alpha,ply+1);
            else {
                int reduction=0;
                if(depth>=3 && legal>=4 && quiet&&!check&&!givesCheck && m!=killer[ply])
                    reduction=min(depth-2,1+(legal>=9)+(depth>=6)+(!pv&&legal>5));
                v=-search(child,d-reduction,-alpha-1,-alpha,ply+1);
                if(reduction && v>alpha) v=-search(child,d,-alpha-1,-alpha,ply+1);
                if(v>alpha && v<beta) v=-search(child,d,-beta,-alpha,ply+1);
            }
            if(v>best){best=v;bestMove=m;}
            if(v>alpha){
                alpha=v;
                if(alpha>=beta){
                    if(quiet && !q){
                        killer[ply]=m;
                        int& h=history[b.us][m];h+=depth*depth*(16384-h)/1024;
                    }
                    break;
                }
            }
        }
        if(!legal && (check||!q)) return check?ply-MATE:0;
        if(!ply) rootMove=bestMove;
        if(slot.key!=key || depth+2>=slot.depth || pv){
            int stored=best+(abs(best)>29000?(best>0?ply:-ply):0);
            slot={key,bestMove,short(stored),(signed char)max(0,depth),(signed char)(best>=beta?1:best<=orig?-1:0)};
        }
        return best;
    }
    int choose(Board b){
        deadline=Clock::now()+chrono::milliseconds(90); nodes=0;
        for(auto& row:history) for(int& v:row) v/=2;
        int answer=0,score=0;
        try{
            for(int d=1;d<=48;d++){
                int window=d<5?32000:32;
                for(;;){
                    int v=search(b,d,max(-32000,score-window),min(32000,score+window),0);
                    if(abs(v-score)<window){score=v;answer=rootMove;break;}
                    window*=2;
                }
                if(abs(score)>29000) break;
            }
        }catch(Stop&){}
        game.push_back(b.key());
        if(answer && b.play(answer)) game.push_back(b.key());
        return answer;
    }
};
extern "C" Search* create(){return new Search{};}
extern "C" void release(Search* s){delete s;}
extern "C" int choose(Search* s,const char* fen){return s->choose(Board(fen));}
