#pragma once
#include "board.h"

// Packed middlegame/endgame scores. The board carries material and square
// terms incrementally. Structural terms are cached by both pawn bitboards.
static void eval_init(void) {
    const int base[]={0,S(99,123),S(348,345),S(363,361),S(511,605),S(1050,1130),0};
    const int pawnRank[]={0,0,2,11,18,35,62,0};
    const int pawnFile[]={1,6,-2,-5,-3,6,9,4};
    const int knightRank[]={-26,-12,0,8,18,19,6,-28};
    const int kingFile[]={19,34,13,-24,-6,-21,39,25};
    for (int s=0;s<64;s++) {
        int r=RANK(s), f=FILE_OF(s), x=min(f,7-f), y=min(r,7-r), center=x+y;
        int central=f==3||f==4;
        int bonus[7];
        bonus[PAWN]=S(pawnRank[r]+pawnFile[f]+(central?(r==1?-16:r<5?14:4):0)
                      +((r==3||r==4)&&x==2?6:0), 4*r-3*x);
        bonus[KNIGHT]=S(knightRank[r]+10*x+4*y-28-(!x?14:0),11*center-44);
        bonus[BISHOP]=S(4*center+4*min(r,3)-19-(!r?9:0)+(x==1&&r==1?12:0),5*center-17);
        bonus[ROOK]=S(3*x+3*r-11+(r==6?11:0),2*x+r-6);
        bonus[QUEEN]=S(3*center-10-(r>2?6:0)+(r==1?6:0),6*center-19);
        bonus[KING]=S(kingFile[f]-16*min(r,3)-5*y,13*center+4*y-53);
        for (int k=PAWN;k<=KING;k++) {
            pst[k][s]=base[k]+bonus[k];
            pst[k+8][s^56]=-pst[k][s];
        }
    }
}

enum { PAWN_CACHE=16384 };
typedef struct { BB key, passed, span[2]; int score; } PawnEntry;
static PawnEntry *pawn_eval(const Board *b,PawnEntry *cache) {
    PawnEntry *e=cache+(b->pawns&(PAWN_CACHE-1));
    if (e->key==b->pawns) return e;
    e->key=b->pawns; e->score=0; e->passed=0;
    for (int c=0;c<2;c++) {
        BB ours=PIECES(b,c,PAWN), theirs=PIECES(b,c^1,PAWN), scanP=ours;
        BB enemyHits=pawn_hits(c^1,theirs);
        int score=0;
        e->span[c]=0;
        while (scanP) {
            int s=pop(&scanP), r=RANK(REL(c,s));
            BB front=ahead[c][s], flanks=adjacent(front), near=adjacent(files[FILE_OF(s)]);
            BB support=pawn[c^1][s]&ours, duo=adjacent(BIT(s))&ours;
            bool opposed=(front&theirs)!=0;
            bool isolated=!(near&ours);
            e->span[c]|=flanks;
            if (!(front&ours) && !opposed && !(flanks&theirs)) e->passed|=BIT(s);
            else if (!opposed && !(front&ours) && (support||duo) && count(flanks&theirs)==1)
                score+=S(3,6)*max(1,r-1);
            if (front&ours) score-=support?S(6,12):S(14,24);
            if (isolated) score-=opposed?S(11,14):S(17,19);
            else if (support||duo) {
                static const int connected[]={0,3,5,9,14,25,44,0};
                int v=connected[r]+(duo?4:0)+4*count(support);
                score+=S(v,v*(r+1)/5);
            } else if (!(near&ours&~flanks) && (enemyHits&BIT(s+step(c)))) score-=S(11,10);
            if ((theirs&BIT(s+step(c))) && r>=4) score-=S(6,9);
        }
        e->score+=c?-score:score;
    }
    return e;
}

typedef struct {
    BB all, twice, pawns, minor, rook, queen, ring;
    int units, attackers;
} Control;
static int activity(const Board *b,const PawnEntry *pe,Control *a,int c) {
    const int weight[]={0,0,4,4,6,10};
    const int mobN[]={-49,-31,-17,-4,5,12,18,22,24};
    const int mobB[]={-40,-26,-14,-5,3,8,14,18,22,24,27,30,32,34};
    int score=0, enemy=c^1, theirKing=b->king[enemy];
    BB ours=b->side[c], occ=OCC(b), ps=ours&b->piece[PAWN], enemyP=PIECES(b,enemy,PAWN);
    BB safe=~(a[enemy].pawns | (ours&b->piece[KING]) | (ps&advance(enemy,occ)));
    BB bishops=ours&b->piece[BISHOP], rooks=ours&b->piece[ROOK];
    if (bishops&(bishops-1)) score+=S(31,52);
    for (int type=KNIGHT;type<=QUEEN;type++) {
        BB pieces=ours&b->piece[type];
        BB blockers=occ;
        if (type==BISHOP) blockers&=~(ours&b->piece[QUEEN]);
        if (type==ROOK) blockers&=~(rooks|(ours&b->piece[QUEEN]));
        while (pieces) {
            int s=pop(&pieces), r=RANK(REL(c,s));
            BB moves=attacks(type,s,blockers);
            int mob=count(moves&safe);
            a[c].twice|=moves&a[c].all;
            a[c].all|=moves;
            if (moves&a[enemy].ring) {
                a[c].attackers++;
                a[c].units+=weight[type]+2*count(moves&a[enemy].ring);
            }
            if (type<=BISHOP) {
                a[c].minor|=moves;
                if (r>=3 && r<=5 && (BIT(s)&a[c].pawns&~pe->span[enemy]))
                    score+=type==KNIGHT?S(27,19):S(13,12);
                if (advance(c,BIT(s))&ps) score+=S(7,3);
                if (type==KNIGHT) score+=S(mobN[mob],mobN[mob]*2/3);
                else {
                    BB color=UINT64_C(0xaa55aa55aa55aa55);
                    if (!(color&BIT(s))) color=~color;
                    score+=S(mobB[mob],mobB[mob])-S(3,4)*count(ps&color);
                    if (count(bishop(s,b->piece[PAWN])&UINT64_C(0x1818000000))>=2) score+=S(9,4);
                }
            } else if (type==ROOK) {
                a[c].rook|=moves;
                score+=S(3,5)*(mob-7);
                BB file=files[FILE_OF(s)];
                if (!(file&ps)) score+=(file&enemyP)?S(13,7):S(27,13);
                else if (mob<=3 && r<2) score-=S(15,5);
                if (r==6 && (RANK(REL(c,theirKing))==7 || (enemyP&ranks[RANK(s)]))) score+=S(16,27);
                if (moves&rooks) score+=S(5,7);
            } else {
                a[c].queen|=moves;
                score+=S(1,3)*(mob-12);
            }
        }
    }
    return score;
}
static int positional(const Board *b,const PawnEntry *pe,Control *a,int c) {
    int other=c^1, k=b->king[c], ek=b->king[other], score=0;
    BB own=b->side[c], enemy=b->side[other], ps=own&b->piece[PAWN], oppP=enemy&b->piece[PAWN];
    BB men=own&~(ps|b->piece[KING]);
    Control us=a[c], them=a[other];
    // Vulnerability to less valuable attackers, loose pieces and pawn forks.
    BB weak=them.all & (~us.all | (them.twice&~us.twice&~us.pawns));
    score-=S(29,30)*count(weak&men);
    score-=S(9,14)*count(weak&ps);
    score-=S(44,32)*count(them.pawns&men);
    score-=S(37,21)*count(them.minor&men&(b->piece[ROOK]|b->piece[QUEEN]));
    score-=S(30,14)*count(them.rook&men&b->piece[QUEEN]);
    BB pushes=advance(c,ps)&~OCC(b)&~them.pawns&(us.all|~them.all);
    score+=S(16,12)*count(pawn_hits(c,pushes)&enemy&~oppP&~us.pawns);
    if (b->phase>=10) {
        BB space=us.twice&~them.pawns&~own&(ranks[3]|ranks[4]|ranks[c?2:5]);
        score+=S(3,0)*count(space);
    }
    // Shelter, open king files, accessible checks and concentrated attacks.
    if (b->phase>=5) {
        int danger=0, f=clamp(FILE_OF(k),1,6);
        for (int i=f-1;i<=f+1;i++) {
            BB file=files[i];
            int s=8*RANK(k)+i;
            if (!(ps&file)) danger+=12+(!(oppP&file)?9:0);
            else if (!(advance(c,BIT(s))&ps)) danger+=(advance(c,advance(c,BIT(s)))&ps)?6:12;
            BB storm=oppP&ahead[c][s];
            if (storm) {
                int nearest=c?63-__builtin_clzll(storm):first(storm);
                danger+=max(0,4-abs(RANK(k)-RANK(nearest)))*5;
            }
        }
        if (them.attackers>=2 || (them.attackers && them.queen)) {
            BB freeSquares=~enemy&(~us.all | (them.twice&~us.twice&~us.pawns&~us.minor));
            BB diag=bishop(k,OCC(b))&freeSquares, line=rook(k,OCC(b))&freeSquares;
            int units=them.units+count(weak&us.ring)*4+count(them.twice&us.ring)*2;
            units+=((knight[k]&them.minor&freeSquares)?4:0)+((line&them.rook)?6:0)
                 +(((line|diag)&them.queen)?7:0)+((diag&them.minor)?3:0);
            units=max(0,units-(them.queen?8:21));
            danger+=min(360,units*units/8);
        }
        if (!them.queen) danger/=2;
        score-=S(danger,0);
    }
    // Passed pawn races: account for both kings and safe promotion paths.
    BB passers=pe->passed&ps;
    while (passers) {
        static const int bonus[]={0,S(1,9),S(6,16),S(12,30),S(26,54),S(53,94),S(95,164)};
        int s=pop(&passers), r=RANK(REL(c,s)), next=s+step(c), w=max(0,r-2);
        BB front=ahead[c][s];
        score+=bonus[r];
        score+=S(0,w*(5*distance(ek,next)-3*distance(k,next)));
        if (!(BIT(next)&OCC(b))) {
            score+=S(4,6)*w;
            if (!(front&(them.all|enemy))) score+=S(8,17)*w;
            else if (!(BIT(next)&them.all)) score+=S(3,6)*w;
        } else score-=S(5,7)*w;
        if (!(enemy&~(oppP|b->piece[KING])) && !(front&OCC(b)) &&
            distance(ek,s+step(c)*(7-r))>min(5,7-r)+(c!=b->turn)) score+=S(0,410);
    }
    return score;
}
static bool dead(const Board *b) {
    if (b->piece[PAWN]|b->piece[ROOK]|b->piece[QUEEN]) return false;
    if (b->phase<=1) return true;
    if (b->piece[KNIGHT]) return false;
    BB color=UINT64_C(0xaa55aa55aa55aa55);
    return !(b->piece[BISHOP]&color) || !(b->piece[BISHOP]&~color);
}
static int evaluate(const Board *b,PawnEntry *cache) {
    PawnEntry *pe=pawn_eval(b,cache);
    int packed=b->score+pe->score;
    Control a[2]={0};
    for (int c=0;c<2;c++) {
        int k=b->king[c];
        a[c].pawns=pawn_hits(c,PIECES(b,c,PAWN));
        a[c].all=a[c].pawns|king[k];
        a[c].twice=a[c].pawns&king[k];
        a[c].ring=king[k]|advance(c,king[k]);
    }
    packed+=activity(b,pe,a,0)-activity(b,pe,a,1);
    packed+=positional(b,pe,a,0)-positional(b,pe,a,1);
    int phase=min(24,b->phase), score=(mid(packed)*phase+end(packed)*(24-phase))/24;
    if (phase<=7) {
        int win=score<0, lose=win^1;
        BB more=b->side[win], less=b->side[lose];
        if (!PIECES(b,win,PAWN)) {
            if (!(less&(less-1))) {
                int k=b->king[lose], f=FILE_OF(k), r=RANK(k);
                int edge=6-min(f,7-f)-min(r,7-r);
                int drive=24*edge+14*(7-distance(b->king[win],k));
                if (phase==2 && count(b->piece[KNIGHT])==2) score/=16;
                else {
                    if (phase==2 && b->piece[BISHOP] && b->piece[KNIGHT]) {
                        if (b->piece[BISHOP]&UINT64_C(0xaa55aa55aa55aa55)) drive+=32*abs(7-f-r);
                        else drive+=32*abs(f-r);
                    }
                    score+=win?-drive:drive;
                }
            } else if (abs(score)<430 && !(more&b->piece[QUEEN])) score/=8;
        } else if (phase==2 && count(b->piece[BISHOP])==2 && PIECES(b,0,BISHOP) && PIECES(b,1,BISHOP)
                   && count(b->piece[BISHOP]&UINT64_C(0xaa55aa55aa55aa55))==1) score=score*5/8;
    }
    return (b->turn?-score:score)+14;
}
