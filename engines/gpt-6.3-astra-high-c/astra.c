#define _POSIX_C_SOURCE 200809L
#include <math.h>
#include <setjmp.h>
#include <pthread.h>
#include <time.h>
#include "eval.h"
#include "kpk.h"
#include "book.h"

enum { MAX_PLY=110, MAX_GAME=512, INF=32000, MATE=31000, WIN=MATE-MAX_PLY,
       INVALID=32767, LOWER=1, UPPER=2, EXACT=3, BUCKETS=1<<19, HISTORY=1024 };
#ifndef NODE_BUDGET
#define NODE_BUDGET 92000
#endif
#ifndef DEADLINE_MS
#define DEADLINE_MS 300
#endif

typedef struct {
    BB key;
    Move move;
    int16_t score, eval;
    uint8_t depth, flags;
} Entry;
typedef struct {
    int eval, previous;
    Move killer[2];
} Frame;
typedef struct {
    Entry table[BUCKETS][2];
    PawnEntry pawns[PAWN_CACHE];
    int16_t correction[2][PAWN_CACHE];
    int16_t history[2][4096], continuation[HISTORY][HISTORY], capture[HISTORY][7];
    Frame stack[MAX_PLY+4];
    BB path[MAX_GAME+MAX_PLY+2];
    BB lastPawns;
    int base, start, lastCount, age, nodes, limit, depth;
    int64_t deadline;
    jmp_buf stop;
    Move roots[MAX_MOVES], choice;
    int indices[MAX_MOVES], rootCount;
} Engine;
static int reduction[64][MAX_MOVES];
static int64_t clock_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC,&ts);
    return (int64_t)ts.tv_sec*1000+ts.tv_nsec/1000000;
}
static void init(void) {
    board_init(); eval_init(); book_init(); kpk_init();
    for (int d=1;d<64;d++) for (int i=1;i<MAX_MOVES;i++)
        reduction[d][i]=(int)(0.55+log(d)*log(i)/2.22);
}
void *astra_new(void) {
    static pthread_once_t once=PTHREAD_ONCE_INIT;
    pthread_once(&once,init);
    return calloc(1,sizeof(Engine));
}
void astra_free(void *engine) { free(engine); }

static inline void visit(Engine *e) {
    if (++e->nodes>=e->limit || (!(e->nodes&511) && clock_ms()>=e->deadline)) longjmp(e->stop,1);
}
static inline int terminal(Engine *e,const Board *b,int ply) {
    if (b->half>=100 || (b->phase<=9 && dead(b))) return 0;
    if (!b->phase && count(b->piece[PAWN])==1) return kpk_score(b);
    int n=e->base+ply;
    // Some runners omit the halfmove clock. Track irreversible moves across
    // calls as well as within the search before scanning for a repetition.
    int start=b->half<ply?n-b->half:e->start;
    for (int i=n-4;i>=start;i-=2) if (e->path[i]==b->key) return 0;
    return INVALID;
}
static inline Entry *probe(Engine *e,BB key) {
    Entry *p=e->table[key&(BUCKETS-1)];
    if (p[0].key==key) return p;
    if (p[1].key==key) return p+1;
    int a=p[0].depth-2*((e->age-p[0].flags)&252);
    int b=p[1].depth-2*((e->age-p[1].flags)&252);
    return p+(b<a);
}
static inline int unpack(int v,int ply) { return v>=WIN?v-ply:v<=-WIN?v+ply:v; }
static inline void store(Engine *e,Entry *p,const Board *b,int ply,int depth,int score,int bound,int eval,Move move) {
    if (p->key==b->key) {
        if (depth+4<p->depth && bound!=EXACT) return;
        if (!move) move=p->move;
    }
    p->key=b->key; p->move=move; p->depth=depth; p->eval=eval;
    p->flags=e->age|bound;
    p->score=score>=WIN?score+ply:score<=-WIN?score-ply:score;
}
static inline int move_id(const Board *b,Move m) { return b->square[FROM(m)]*64+TO(m); }
static inline void adjust(int16_t *cell,int bonus) {
    *cell+=bonus-*cell*abs(bonus)/16384;
}
static inline void reward(Engine *e,const Board *b,Frame *ss,Move m,int bonus) {
    int id=move_id(b,m), v=victim(b,m);
    if (v||PROMO(m)) adjust(&e->capture[id][v],bonus);
    else {
        adjust(&e->history[b->turn][m],bonus);
        if (ss[-1].previous) adjust(&e->continuation[ss[-1].previous][id],bonus);
        if (ss[-2].previous) adjust(&e->continuation[ss[-2].previous][id],bonus/2);
    }
}
static inline int quiet_score(Engine *e,const Board *b,Frame *ss,Move m) {
    int id=move_id(b,m);
    return e->history[b->turn][m]+e->continuation[ss[-1].previous][id]
           +e->continuation[ss[-2].previous][id]/2;
}
static void order(Engine *e,const Board *b,Frame *ss,Move *moves,int *scores,int n,Move tt,bool qs) {
    for (int i=0;i<n;i++) {
        Move m=moves[i];
        int v=victim(b,m);
        if (m==tt) scores[i]=2000000;
        else if (v || PROMO(m)) {
            int id=move_id(b,m);
            int good=qs || see(b,m,-70);
            scores[i]=(good?500000:-150000)+value[v]*32-value[TYPE(b->square[FROM(m)])]/4
                       +value[PROMO(m)]*32+e->capture[id][v];
        } else if (m==ss->killer[0]) scores[i]=120000;
        else if (m==ss->killer[1]) scores[i]=110000;
        else scores[i]=quiet_score(e,b,ss,m);
    }
}
static inline Move pick(Move *moves,int *scores,int i,int n) {
    int k=i;
    for (int j=i+1;j<n;j++) if (scores[j]>scores[k]) k=j;
    Move m=moves[k]; moves[k]=moves[i]; moves[i]=m;
    scores[k]=scores[i];
    return m;
}
static bool has_move(const Board *b) {
    Move list[MAX_MOVES]; Board child;
    int n=generate(b,list,false);
    for (int i=n-1;i>=0;--i) if (play(b,&child,list[i])) return true;
    return false;
}
static int quiesce(Engine *e,const Board *b,int ply,int alpha,int beta,bool inCheck) {
    visit(e);
    int result=terminal(e,b,ply);
    if (result!=INVALID) return result;
    if (ply>=MAX_PLY) return evaluate(b,e->pawns);
    e->path[e->base+ply]=b->key;
    Entry *tt=probe(e,b->key);
    bool hit=tt->key==b->key;
    int ttScore=hit?unpack(tt->score,ply):0;
    if (hit && ((ttScore>=beta && (tt->flags&LOWER)) || (ttScore<=alpha && (tt->flags&UPPER)) || (tt->flags&3)==EXACT))
        return ttScore;
    int initial=alpha, eval=INVALID, best=-INF;
    if (!inCheck) {
        if (b->phase<=6 && count(b->side[b->turn])<=2 && !has_move(b)) return 0;
        eval=hit?tt->eval:evaluate(b,e->pawns);
        best=eval+e->correction[b->turn][b->pawns&(PAWN_CACHE-1)]/128;
        if (best>=beta) return best;
        if (best>alpha) alpha=best;
    }
    Move moves[MAX_MOVES], bestMove=0;
    int scores[MAX_MOVES], n=generate(b,moves,!inCheck);
    Frame *ss=&e->stack[ply+2];
    order(e,b,ss,moves,scores,n,hit?tt->move:0,true);
    for (int i=0;i<n;i++) {
        Move m=pick(moves,scores,i,n);
        if (!inCheck && !PROMO(m)) {
            if (eval+value[victim(b,m)]+205<alpha) continue;
            if (!see(b,m,-75)) continue;
        }
        Board child;
        if (!play(b,&child,m)) continue;
        ss->previous=move_id(b,m);
        int score=-quiesce(e,&child,ply+1,-beta,-alpha,check(&child));
        if (score>best) {
            best=score; bestMove=m;
            if (score>alpha) alpha=score;
            if (score>=beta) break;
        }
    }
    if (best==-INF) return -MATE+ply;
    store(e,tt,b,ply,0,best,best>=beta?LOWER:best>initial?EXACT:UPPER,eval,bestMove);
    return best;
}

// Fail-soft principal variation search. A nonzero excluded move requests a
// singularity test, not a search of the actual position, so bypass its TT.
static int search(Engine *e,const Board *b,int ply,int depth,int alpha,int beta,
                  bool inCheck,bool cut,Move excluded) {
    if (depth<=0) return quiesce(e,b,ply,alpha,beta,inCheck);
    visit(e);
    bool root=ply==0, pv=beta-alpha>1;
    if (!root) {
        int result=terminal(e,b,ply);
        if (result!=INVALID) return result;
        if (ply>=MAX_PLY) return evaluate(b,e->pawns);
        alpha=max(alpha,-MATE+ply); beta=min(beta,MATE-ply-1);
        if (alpha>=beta) return alpha;
    }
    e->path[e->base+ply]=b->key;
    Frame *ss=e->stack+ply+2;
    Entry *tt=probe(e,b->key);
    bool hit=tt->key==b->key && !excluded;
    int ttScore=hit?unpack(tt->score,ply):0, flags=hit?tt->flags&3:0, ttDepth=hit?tt->depth:0;
    Move ttMove=hit?tt->move:0;
    if (!pv && hit && ttDepth>=depth && ((ttScore>=beta && (flags&LOWER)) || (ttScore<=alpha && (flags&UPPER)))) {
        if (ttScore>=beta && ttMove && !victim(b,ttMove) && !PROMO(ttMove))
            reward(e,b,ss,ttMove,min(900,depth*depth*18));
        return ttScore;
    }
    int raw=inCheck?INVALID:hit?tt->eval:evaluate(b,e->pawns);
    int16_t *correction=&e->correction[b->turn][b->pawns&(PAWN_CACHE-1)];
    ss->eval=inCheck?INVALID:raw+*correction/128;
    bool improving=!inCheck && ply>=2 && ss->eval>ss[-2].eval;
    int eval=ss->eval;
    if (!inCheck && hit && abs(ttScore)<WIN && ((ttScore>eval && (flags&LOWER)) || (ttScore<eval && (flags&UPPER)))) eval=ttScore;
    if (!pv && !inCheck && !excluded && abs(beta)<WIN) {
        // Reverse futility, razoring and adaptive null move. Disallow null
        // in pawn-only endings where passing would often be an advantage.
        if (depth<=7 && eval-82*depth+52*improving>=beta) return (eval+beta)/2;
        if (depth<=2 && eval+185*depth<alpha) {
            int q=quiesce(e,b,ply,alpha,beta,false);
            if (q<=alpha) return q;
        }
        if (depth>=3 && ss[-1].previous && eval>=beta && raw>=beta-35*depth+80 &&
            (b->side[b->turn]&~(b->piece[PAWN]|b->piece[KING]))) {
            Board pass=*b;
            pass.turn^=1; pass.key^=zturn^zep[b->ep]; pass.ep=0;
            int r=3+depth/4+min(3,(eval-beta)/190);
            ss->previous=0;
            int score=-search(e,&pass,ply+1,depth-r,-beta,1-beta,false,!cut,0);
            if (score>=beta) return score>=WIN?beta:score;
        }
    }
    if (depth>=5 && !ttMove && !inCheck && !excluded && (pv||cut)) depth--;
    int initial=alpha, best=-INF, tried=0, quietCount=0;
    Move moves[MAX_MOVES], bestMove=0;
    int scores[MAX_MOVES], n;
    if (root) {
        n=e->rootCount; memcpy(moves,e->roots,n*sizeof(Move));
        if (e->choice) ttMove=e->choice;
    } else n=generate(b,moves,false);
    order(e,b,ss,moves,scores,n,ttMove,false);
    for (int i=0;i<n;i++) {
        Move m=pick(moves,scores,i,n);
        if (m==excluded) continue;
        bool quiet=!victim(b,m) && !PROMO(m);
        int hist=quiet?quiet_score(e,b,ss,m):0;
        Board child;
        if (!play(b,&child,m)) continue;
        bool gives=check(&child);
        if (tried && !root && !inCheck && !gives && best>-WIN) {
            if (quiet && !pv) {
                if (depth<=6 && quietCount>=(3+depth*depth)/(2-improving)) continue;
                if (depth<=4 && eval+94*depth+95+hist/100<=alpha) continue;
                if (depth<=3 && hist< -4400*depth) continue;
            }
            if (depth<=6 && !see(b,m,quiet?-65*depth:-25*depth*depth)) continue;
        }
        int extension=gives && ply<2*e->depth && (quiet || see(b,m,-60));
        if (!root && !excluded && depth>=6 && m==ttMove && (flags&LOWER) && ttDepth>=depth-3 &&
            abs(ttScore)<WIN && ply<2*e->depth) {
            int threshold=ttScore-3*depth;
            int other=search(e,b,ply,(depth-1)/2,threshold-1,threshold,inCheck,cut,m);
            if (other<threshold) extension=1;
            else if (threshold>=beta) return threshold;
        }
        int nextDepth=depth+extension-1;
        ss->previous=move_id(b,m);
        int score;
        if (!tried) score=-search(e,&child,ply+1,nextDepth,-beta,-alpha,gives,!pv&&!cut,0);
        else {
            int r=0;
            if (depth>=3 && tried>=2+pv && !gives && (quiet || !see(b,m,0))) {
                r=reduction[min(depth,63)][tried+1]+cut+!improving-pv-inCheck;
                if (quiet) r-=hist/7200+(m==ss->killer[0] || m==ss->killer[1]);
                else r-=2;
                r=clamp(r,0,nextDepth-1);
            }
            score=-search(e,&child,ply+1,nextDepth-r,-alpha-1,-alpha,gives,true,0);
            if (r && score>alpha) score=-search(e,&child,ply+1,nextDepth,-alpha-1,-alpha,gives,!cut,0);
            if (pv && score>alpha && score<beta)
                score=-search(e,&child,ply+1,nextDepth,-beta,-alpha,gives,false,0);
        }
        moves[tried++]=m;
        quietCount+=quiet;
        if (score>best) {
            best=score; bestMove=m;
            if (score>alpha) {
                alpha=score;
                if (root) e->choice=m;
            }
            if (alpha>=beta) {
                if (quiet && m!=ss->killer[0]) {
                    ss->killer[1]=ss->killer[0]; ss->killer[0]=m;
                }
                int bonus=min(2000,40*depth*depth+65*depth);
                reward(e,b,ss,m,bonus);
                for (int j=0;j<tried-1;j++) {
                    Move bad=moves[j];
                    if (quiet || victim(b,bad) || PROMO(bad)) reward(e,b,ss,bad,-bonus*3/4);
                }
                break;
            }
        }
    }
    if (!tried) return excluded?alpha:inCheck?-MATE+ply:0;
    if (!excluded) {
        int bound=best>=beta?LOWER:best>initial?EXACT:UPPER;
        store(e,tt,b,ply,depth,best,bound,raw,bestMove);
        // Learn persistent static-evaluation errors for this pawn structure.
        // Only quiet results with a bound in the right direction are useful.
        if (!inCheck && abs(best)<WIN && !victim(b,bestMove) && !PROMO(bestMove)
            && (bound!=LOWER || best>ss->eval) && (bound!=UPPER || best<ss->eval)) {
            int error=best-ss->eval;
            adjust(correction,clamp(error*depth*2,-1800,1800));
        }
    }
    return best;
}

static void deepen(Engine *e,const Board *b) {
    // A deterministic work budget is the normal stop condition. The clock
    // is a separate safety net for CPU contention and runs in qsearch too.
    if (setjmp(e->stop)) return;
    int previous=0, stable=0;
    for (int d=1;d<=50;d++) {
        Move old=e->choice;
        e->depth=d;
        int window=d>=5?28:INF;
        int alpha=max(-INF,previous-window), beta=min(INF,previous+window);
        int score;
        for (;;) {
            score=search(e,b,0,d,alpha,beta,check(b),false,0);
            if (score<=alpha) alpha=max(-INF,score-window);
            else if (score>=beta) beta=min(INF,score+window);
            else break;
            window+=window/2;
        }
        stable=old==e->choice?stable+1:0;
        int target=(stable>=4 && score>=previous-18)?55:stable>=2?72:95;
        if (abs(score)>=WIN || e->nodes>e->limit*target/100) break;
        previous=score;
    }
}

// Strip check suffixes only. The exact input index is retained even when
// there are multiple pieces of the same kind that can reach a square.
static int san_index(const char *list,const char *san) {
    int len=strlen(san);
    for (int i=0;*list;i++) {
        const char *next=strchr(list,' ');
        int n=next?(int)(next-list):(int)strlen(list);
        if (n && (list[n-1]=='+'||list[n-1]=='#')) n--;
        if (len==n && !memcmp(list,san,n)) return i;
        if (!next) break;
        list=next+1;
    }
    return -1;
}
static void restrict_root(Engine *e,const Board *b,const char *list) {
    Move moves[MAX_MOVES], legal[MAX_MOVES];
    int n=generate(b,moves,false), size=0;
    Board child;
    for (int i=0;i<n;i++) if (play(b,&child,moves[i])) legal[size++]=moves[i];
    e->rootCount=0;
    for (int i=0;i<size;i++) {
        Move m=legal[i];
        int f=FROM(m), t=TO(m), type=TYPE(b->square[f]);
        char san[12], *p=san;
        if (type==KING && abs(f-t)==2) strcpy(san,t>f?"O-O":"O-O-O");
        else {
            if (type!=PAWN) {
                *p++=letters[type];
                bool rival=false,file=false,rank=false;
                for (int j=0;j<size;j++) {
                    int other=FROM(legal[j]);
                    if (TO(legal[j])!=t || f==other || b->square[other]!=b->square[f]) continue;
                    rival=true; file|=FILE_OF(f)==FILE_OF(other); rank|=RANK(f)==RANK(other);
                }
                if (rival && (!file||rank)) *p++='a'+FILE_OF(f);
                if (file) *p++='1'+RANK(f);
            } else if (victim(b,m)) *p++='a'+FILE_OF(f);
            if (victim(b,m)) *p++='x';
            *p++='a'+FILE_OF(t); *p++='1'+RANK(t);
            if (PROMO(m)) { *p++='='; *p++=letters[PROMO(m)]; }
            *p=0;
        }
        int idx=san_index(list,san);
        if (idx>=0) {
            e->indices[e->rootCount]=idx;
            e->roots[e->rootCount++]=m;
        }
    }
}
int astra_choose(void *engine,const char *fen,int ply,const char *list) {
    Engine *e=engine;
    e->deadline=clock_ms()+DEADLINE_MS;
    Board b;
    if (!parse(&b,fen)) return 0;
    restrict_root(e,&b,list);
    if (!e->rootCount) return 0;
    e->base=clamp(ply,0,MAX_GAME-1);
    if (e->lastPawns!=b.pawns || e->lastCount!=count(OCC(&b)) || e->base==0) {
        e->start=e->base;
        e->lastPawns=b.pawns;
        e->lastCount=count(OCC(&b));
    }
    e->path[e->base]=b.key;
    e->age=(e->age+4)&252;
    e->nodes=e->depth=0;
    e->limit=NODE_BUDGET;
    // Do not spend a full search on the same perpetual over and over.
    int repeats=0;
    for (int j=e->base-4;j>=e->start;j-=2) repeats+=e->path[j]==b.key;
    if (repeats>=2) e->limit/=4;
    e->choice=book_move(b.key);
    int i=0;
    while (i<e->rootCount && e->roots[i]!=e->choice) i++;
    if (i==e->rootCount) {
        e->choice=e->roots[0];
        if (e->rootCount>1) {
            e->choice=0;
            memset(e->stack,0,sizeof e->stack);
            for (int c=0;c<2;c++) for (int j=0;j<4096;j++) e->history[c][j]/=2;
            deepen(e,&b);
        }
        for (i=0;i<e->rootCount && e->roots[i]!=e->choice;i++);
        if (i==e->rootCount) i=0;
    }
    Board next;
    if (play(&b,&next,e->roots[i])) e->path[e->base+1]=next.key;
    return e->indices[i];
}
