// a1 = bit 0. Piece codes are the type | (color << 3); zero means empty.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#ifdef __BMI2__
#include <immintrin.h>
#endif

typedef uint64_t BB;
typedef uint16_t Move;
enum { WHITE, BLACK };
enum { EMPTY, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING };
enum { WK = 1, WQ = 2, BK = 4, BQ = 8, MAX_MOVES = 256 };
#define PC(c,t) ((c)*8+(t))
#define TYPE(p) ((p)&7)
#define BIT(s) (UINT64_C(1)<<(s))
#define FILE_A UINT64_C(0x0101010101010101)
#define FILE_H (FILE_A<<7)
#define RANK_1 UINT64_C(255)
#define FILE_OF(s) ((s)&7)
#define RANK(s) ((s)>>3)
#define REL(c,s) ((s)^((c)*56))
#define MOVE(f,t) ((f)|((t)<<6))
#define FROM(m) ((m)&63)
#define TO(m) (((m)>>6)&63)
#define PROMO(m) ((m)>>12)
#define PIECES(b,c,t) ((b)->piece[t] & (b)->side[c])
#define OCC(b) ((b)->side[0] | (b)->side[1])
#define S(mg,eg) ((mg) + (eg)*65536)
static inline int mid(int v) { return (int16_t)v; }
static inline int end(int v) { return (v+32768)>>16; }
static inline int min(int a,int b) { return a<b?a:b; }
static inline int max(int a,int b) { return a>b?a:b; }
static inline int clamp(int v,int a,int b) { return min(max(v,a),b); }
static inline int count(BB x) { return __builtin_popcountll(x); }
static inline int first(BB x) { return __builtin_ctzll(x); }
static inline int pop(BB *x) { int s=first(*x); *x&=*x-1; return s; }
static inline BB advance(int c,BB x) { return c ? x>>8 : x<<8; }
static inline BB adjacent(BB x) { return ((x&~FILE_A)>>1) | ((x&~FILE_H)<<1); }
static inline BB pawn_hits(int c,BB x) { return advance(c,adjacent(x)); }
static inline int step(int c) { return c?-8:8; }
static inline int distance(int a,int b) { return max(abs(FILE_OF(a)-FILE_OF(b)),abs(RANK(a)-RANK(b))); }

typedef struct {
    BB piece[7], side[2], key, pawns;
    uint8_t square[64], king[2], turn, castle, ep, half;
    int score, phase;
} Board;
static const int phaseValue[] = {0,0,1,1,2,4,0};
static const int value[] = {0,100,325,345,530,1000,20000};
static const char letters[] = " PNBRQK  pnbrqk";
static int pst[16][64];
static BB knight[64], king[64], pawn[2][64], ahead[2][64], files[8], ranks[8];
static BB zpiece[16][64], zturn, zcastle[16], zep[64];
static int keep[64];

// Sliding attacks use compressed occupancy when available. On other CPUs
// the equivalent ray scan takes the nearest blocker in each direction.
static BB ray[8][64];
static BB scan(int s, BB occ, int start) {
    BB result=0;
    for (int d=start; d<start+4; ++d) {
        BB line=ray[d][s], block=line&occ;
        if (block) line ^= ray[d][d&1 ? 63-__builtin_clzll(block) : first(block)];
        result |= line;
    }
    return result;
}
#ifdef __BMI2__
static BB slider[107648], masks[2][64], *table[2][64];
static inline BB rook(int s,BB o) { return table[0][s][_pext_u64(o,masks[0][s])]; }
static inline BB bishop(int s,BB o) { return table[1][s][_pext_u64(o,masks[1][s])]; }
#else
static inline BB rook(int s,BB o) { return scan(s,o,0); }
static inline BB bishop(int s,BB o) { return scan(s,o,4); }
#endif
static inline BB attacks(int t,int s,BB o) {
    if (t==KNIGHT) return knight[s];
    if (t==BISHOP) return bishop(s,o);
    if (t==ROOK) return rook(s,o);
    if (t==QUEEN) return rook(s,o)|bishop(s,o);
    return king[s];
}
static inline bool attacked(const Board *b,int s,int by) {
    BB us=b->side[by], occ=OCC(b);
    return (us & ((pawn[by^1][s]&b->piece[PAWN]) | (knight[s]&b->piece[KNIGHT]) | (king[s]&b->piece[KING])))
        || (bishop(s,occ)&us&(b->piece[BISHOP]|b->piece[QUEEN]))
        || (rook(s,occ)&us&(b->piece[ROOK]|b->piece[QUEEN]));
}
static inline bool check(const Board *b) { return attacked(b,b->king[b->turn],b->turn^1); }
static BB random_key(void) {
    static BB x=UINT64_C(0x64e278931c058fab);
    x ^= x>>12; x ^= x<<25; x ^= x>>27;
    return x*UINT64_C(2685821657736338717);
}
static void board_init(void) {
    const int dir[]={1,-1,8,-8,7,-7,9,-9};
    for (int i=0;i<8;i++) { files[i]=FILE_A<<i; ranks[i]=RANK_1<<(8*i); }
    for (int s=0;s<64;s++) {
        keep[s]=15;
        for (int i=0;i<8;i++) {
            int u=s+dir[i];
            while ((unsigned)u<64 && distance(u,u-dir[i])==1) {
                ray[i][s]|=BIT(u); u+=dir[i];
            }
        }
        for (int u=0;u<64;u++) {
            int dx=abs(FILE_OF(s)-FILE_OF(u)),dy=abs(RANK(s)-RANK(u));
            if (dx*dy==2) knight[s]|=BIT(u);
            if (max(dx,dy)==1) king[s]|=BIT(u);
        }
        for (int c=0;c<2;c++) {
            ahead[c][s]=ray[2+c][s];
            pawn[c][s]=pawn_hits(c,BIT(s));
        }
        for (int p=0;p<16;p++) zpiece[p][s]=random_key();
        if (s) zep[s]=random_key();
    }
    keep[0]^=WQ; keep[4]^=WK|WQ; keep[7]^=WK;
    keep[56]^=BQ; keep[60]^=BK|BQ; keep[63]^=BK;
    for (int i=0;i<16;i++) zcastle[i]=random_key();
    zturn=random_key();
#ifdef __BMI2__
    BB *ptr=slider;
    for (int k=0;k<2;k++) for (int s=0;s<64;s++) {
        BB edges=((files[0]|files[7])&~files[FILE_OF(s)]) | ((ranks[0]|ranks[7])&~ranks[RANK(s)]);
        BB m=masks[k][s]=scan(s,0,k*4)&~edges;
        table[k][s]=ptr;
        for (BB i=0;i<BIT(count(m));i++) *ptr++=scan(s,_pdep_u64(i,m),k*4);
    }
#endif
}

static inline void toggle(Board *b,int p,int s,int delta) {
    int t=TYPE(p);
    b->side[p>>3]^=BIT(s); b->piece[t]^=BIT(s);
    b->key^=zpiece[p][s];
    if (t==PAWN) b->pawns^=zpiece[p][s];
    b->score+=delta*pst[p][s]; b->phase+=delta*phaseValue[t];
    b->square[s]=delta>0?p:0;
}
static bool parse(Board *b,const char *fen) {
    memset(b,0,sizeof *b);
    char layout[80], side[8], rights[8]="-", ep[8]="-";
    int half=0;
    if (sscanf(fen,"%79s %7s %7s %7s %d",layout,side,rights,ep,&half)<2) return false;
    int i=0;
    for (char *s=layout;*s;s++) {
        if (*s=='/') continue;
        if (*s>='1' && *s<='8') { i+=*s-'0'; continue; }
        const char *p=strchr(letters,*s);
        if (!p || i>=64) return false;
        int code=p-letters, sq=(i++)^56;
        toggle(b,code,sq,1);
        if (TYPE(code)==KING) b->king[code>>3]=sq;
    }
    if (i!=64 || !PIECES(b,0,KING) || !PIECES(b,1,KING) || (b->piece[PAWN]&(ranks[0]|ranks[7]))) return false;
    b->turn=side[0]=='b';
    // The verifier can serialize empty rights as an empty field instead of '-'.
    if (ep[0]>='0' && ep[0]<='9') {
        half=atoi(ep); strcpy(ep,rights); strcpy(rights,"-");
    }
    b->half=clamp(half,0,100);
    for (int k=0;k<4;k++) if (strchr(rights,"KQkq"[k])) b->castle|=1<<k;
    if (ep[0]>='a' && ep[0]<='h' && ep[1]==(b->turn?'3':'6')) {
        int s=ep[0]-'a'+8*(ep[1]-'1');
        if (!b->square[s] && b->square[s-step(b->turn)]==PC(b->turn^1,PAWN)
            && (pawn[b->turn^1][s]&PIECES(b,b->turn,PAWN))) b->ep=s;
    }
    b->key^=zcastle[b->castle]^zep[b->ep]^(b->turn?zturn:0);
    return true;
}
static inline int victim(const Board *b,Move m) {
    return b->ep && TO(m)==b->ep && TYPE(b->square[FROM(m)])==PAWN ? PAWN : TYPE(b->square[TO(m)]);
}
static inline void emit_pawn(Move *list,int *n,int s,int t) {
    if (BIT(t)&(ranks[0]|ranks[7])) {
        for (int p=QUEEN;p>=KNIGHT;p--) list[(*n)++]=MOVE(s,t)|(p<<12);
    } else list[(*n)++]=MOVE(s,t);
}
static int generate(const Board *b,Move *list,bool tactical) {
    int c=b->turn, n=0, d=step(c);
    BB us=b->side[c], them=b->side[c^1], occ=us|them;
    BB pawns=us&b->piece[PAWN], targets=them|(b->ep?BIT(b->ep):0);
    BB singles=advance(c,pawns)&~occ;
    if (!tactical) {
        BB doubles=advance(c,singles&ranks[c?5:2])&~occ;
        while (doubles) { int t=pop(&doubles); list[n++]=MOVE(t-2*d,t); }
    } else singles&=ranks[0]|ranks[7];
    while (singles) { int t=pop(&singles); emit_pawn(list,&n,t-d,t); }
    BB left=advance(c,(pawns&~FILE_A)>>1)&targets, right=advance(c,(pawns&~FILE_H)<<1)&targets;
    while (left) { int t=pop(&left); emit_pawn(list,&n,t-d+1,t); }
    while (right) { int t=pop(&right); emit_pawn(list,&n,t-d-1,t); }
    targets=tactical?them:~us;
    for (int t=KNIGHT;t<=KING;t++) {
        BB pieces=us&b->piece[t];
        while (pieces) {
            int s=pop(&pieces);
            BB dest=attacks(t,s,occ)&targets;
            while (dest) { int u=pop(&dest); list[n++]=MOVE(s,u); }
        }
    }
    int home=REL(c,4), rights=(b->castle>>(2*c))&3;
    if (!tactical && rights && b->king[c]==home && !check(b)) {
        if ((rights&1) && b->square[home+3]==PC(c,ROOK) && !(occ&(UINT64_C(0x60)<<(56*c)))
            && !attacked(b,home+1,c^1)) list[n++]=MOVE(home,home+2);
        if ((rights&2) && b->square[home-4]==PC(c,ROOK) && !(occ&(UINT64_C(0x0e)<<(56*c)))
            && !attacked(b,home-1,c^1)) list[n++]=MOVE(home,home-2);
    }
    return n;
}
static inline bool play(const Board *b,Board *next,Move m) {
    *next=*b;
    int c=b->turn, f=FROM(m), t=TO(m), p=b->square[f], kind=TYPE(p);
    int taken=(kind==PAWN && b->ep && t==b->ep)?t-step(c):t;
    int cap=b->square[taken];
    if (cap) toggle(next,cap,taken,-1);
    toggle(next,p,f,-1);
    toggle(next,PROMO(m)?PC(c,PROMO(m)):p,t,1);
    if (kind==KING) {
        next->king[c]=t;
        if (abs(f-t)==2) {
            toggle(next,PC(c,ROOK),t>f?f+3:f-4,-1);
            toggle(next,PC(c,ROOK),(t+f)/2,1);
        }
    }
    if (attacked(next,next->king[c],c^1)) return false;
    next->ep=0;
    if (kind==PAWN && abs(t-f)==16 && (pawn[c][(t+f)/2]&PIECES(b,c^1,PAWN))) next->ep=(t+f)/2;
    next->castle&=keep[f]&keep[t];
    next->half=kind==PAWN||cap ? 0 : b->half+1;
    next->turn^=1;
    next->key^=zturn^zcastle[b->castle]^zcastle[next->castle]^zep[b->ep]^zep[next->ep];
    return true;
}

// Threshold static exchange test. Remove the least valuable attacker in
// turn, exposing sliding x-rays; either player can stop the exchange.
static inline bool see(const Board *b,Move m,int threshold) {
    int f=FROM(m), t=TO(m), type=TYPE(b->square[f]);
    if (PROMO(m) || (type==PAWN && t==b->ep) || (type==KING && abs(f-t)==2)) return true;
    int balance=value[TYPE(b->square[t])]-threshold;
    if (balance<0) return false;
    balance-=value[type];
    if (balance>=0) return true;
    BB occ=OCC(b)&~BIT(f)&~BIT(t);
    BB diag=b->piece[BISHOP]|b->piece[QUEEN], orth=b->piece[ROOK]|b->piece[QUEEN];
    BB all=(pawn[0][t]&PIECES(b,1,PAWN)) | (pawn[1][t]&PIECES(b,0,PAWN))
        | (knight[t]&b->piece[KNIGHT]) | (king[t]&b->piece[KING])
        | (bishop(t,occ)&diag) | (rook(t,occ)&orth);
    int c=b->turn^1;
    for (;;) {
        BB attackers=all&occ&b->side[c];
        if (!attackers) break;
        int k=PAWN;
        while (!(attackers&b->piece[k])) ++k;
        occ^=BIT(first(attackers&b->piece[k]));
        if (k==PAWN || k==BISHOP || k==QUEEN) all|=bishop(t,occ)&diag;
        if (k==ROOK || k==QUEEN) all|=rook(t,occ)&orth;
        c^=1;
        balance=-balance-1-value[k];
        if (balance>=0) {
            if (k==KING && (all&occ&b->side[c])) c^=1;
            break;
        }
    }
    return c!=b->turn;
}
