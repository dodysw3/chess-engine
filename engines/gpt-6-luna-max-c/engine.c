#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* A compact 0x88 chess engine: iterative-deepening PVS, TT, quiescence,
   null-move pruning, LMR, repetition detection and tapered evaluation. */

enum { EMPTY=0, PAWN=1, KNIGHT=2, BISHOP=3, ROOK=4, QUEEN=5, KING=6 };
enum { WK=1, WQ=2, BK=4, BQ=8 };
enum { MF_EP=1, MF_CASTLE=2, MF_DOUBLE=4 };
enum { INF=32000, MATE=30000, MAX_PLY=128, MAX_MOVES=256, TT_BITS=19, TT_SIZE=(1<<TT_BITS) };

typedef struct { int from, to, promo, flags; } Move;
typedef struct {
    int8_t board[128];
    int side, castle, ep, halfmove, fullmove;
    uint64_t hash;
} Position;
typedef struct {
    uint64_t key;
    int16_t score;
    int8_t depth, flag, age;
    uint16_t move;
} TTEntry;
typedef struct {
    int castle, ep, halfmove, captured, capture_sq;
    uint64_t hash;
} Undo;

enum { TT_EXACT=0, TT_ALPHA=1, TT_BETA=2 };

static const int piece_value[7] = {0,100,320,335,500,950,0};
static const int phase_value[7] = {0,0,1,1,2,4,0};
static const int knight_dirs[8] = {-33,-31,-18,-14,14,18,31,33};
static const int king_dirs[8] = {-17,-16,-15,-1,1,15,16,17};
static const int bishop_dirs[4] = {-17,-15,15,17};
static const int rook_dirs[4] = {-16,-1,1,16};
static uint64_t z_piece[13][128], z_castle[16], z_ep[8], z_side;
static TTEntry tt[TT_SIZE];
static int history_score[2][128][128];
static Move killers[MAX_PLY][2];
static uint8_t killer_valid[MAX_PLY][2];
static uint64_t nodes, rep_hash[MAX_PLY];
static int stopped, tt_age, max_depth;
static double deadline;

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static uint64_t splitmix64(uint64_t *x) {
    uint64_t z = (*x += UINT64_C(0x9e3779b97f4a7c15));
    z = (z ^ (z >> 30)) * UINT64_C(0xbf58476d1ce4e5b9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94d049bb133111eb);
    return z ^ (z >> 31);
}
static int pindex(int p) { return p > 0 ? p : 6 - p; }
static int valid_sq(int s) { return (s & 0x88) == 0; }
static int file_of(int s) { return s & 7; }
static int rank_of(int s) { return s >> 4; }
static int color_of(int p) { return p > 0 ? 0 : 1; }
static int abs_i(int x) { return x < 0 ? -x : x; }

static void init_zobrist(void) {
    uint64_t seed = UINT64_C(0x47364c554e414d41);
    for (int p=1; p<=12; ++p)
        for (int s=0; s<128; ++s) if (valid_sq(s)) z_piece[p][s] = splitmix64(&seed);
    for (int i=0; i<16; ++i) z_castle[i] = splitmix64(&seed);
    for (int i=0; i<8; ++i) z_ep[i] = splitmix64(&seed);
    z_side = splitmix64(&seed);
}

static uint64_t position_hash(const Position *p) {
    uint64_t h = z_castle[p->castle & 15];
    if (p->side) h ^= z_side;
    if (p->ep >= 0) h ^= z_ep[file_of(p->ep)];
    for (int s=0; s<128; ++s) if (valid_sq(s) && p->board[s])
        h ^= z_piece[pindex(p->board[s])][s];
    return h;
}

static int parse_square(const char *s) {
    if (!s || s[0] < 'a' || s[0] > 'h' || s[1] < '1' || s[1] > '8') return -1;
    return (8 - (s[1]-'0')) * 16 + (s[0]-'a');
}
static void square_name(int s, char *out) {
    out[0] = (char)('a' + file_of(s)); out[1] = (char)('8' - rank_of(s)); out[2] = '\0';
}
static int piece_from_char(char c) {
    int t;
    switch (tolower((unsigned char)c)) {
        case 'p': t=PAWN; break; case 'n': t=KNIGHT; break;
        case 'b': t=BISHOP; break; case 'r': t=ROOK; break;
        case 'q': t=QUEEN; break; case 'k': t=KING; break;
        default: return 0;
    }
    return isupper((unsigned char)c) ? t : -t;
}

static int parse_fen(Position *p, const char *fen) {
    memset(p, 0, sizeof(*p));
    p->ep = -1;
    const char *s = fen;
    int row=0, file=0;
    while (*s && *s != ' ') {
        char c=*s++;
        if (c=='/') { if (file != 8 || row >= 7) return 0; row++; file=0; }
        else if (c>='1' && c<='8') { file += c-'0'; if (file>8) return 0; }
        else { if (file>=8 || row>=8 || !piece_from_char(c)) return 0; p->board[row*16+file++] = (int8_t)piece_from_char(c); }
    }
    if (row != 7 || file != 8 || *s != ' ') return 0;
    while (*s==' ') s++;
    if (*s=='w') p->side=0; else if (*s=='b') p->side=1; else return 0;
    while (*s && *s!=' ') s++;
    while (*s==' ') s++;
    if (*s=='-') s++; else {
        while (*s && *s!=' ') {
            if (*s=='K') p->castle|=WK; else if (*s=='Q') p->castle|=WQ;
            else if (*s=='k') p->castle|=BK; else if (*s=='q') p->castle|=BQ;
            else return 0;
            s++;
        }
    }
    while (*s==' ') s++;
    if (*s=='-') s++; else {
        char ep[3]={s[0],s[1],0}; p->ep=parse_square(ep); if (p->ep<0) return 0; s+=2;
    }
    while (*s==' ') s++;
    p->halfmove=atoi(s); while (*s && *s!=' ') s++; while (*s==' ') s++;
    p->fullmove=atoi(s);
    p->hash=position_hash(p);
    return 1;
}

static int find_king(const Position *p, int side) {
    int king = side==0 ? KING : -KING;
    for (int s=0; s<128; ++s) if (valid_sq(s) && p->board[s]==king) return s;
    return -1;
}
static int square_attacked(const Position *p, int sq, int by_side) {
    int pawn = by_side==0 ? PAWN : -PAWN;
    int p1 = by_side==0 ? sq+15 : sq-15;
    int p2 = by_side==0 ? sq+17 : sq-17;
    if (valid_sq(p1) && p->board[p1]==pawn) return 1;
    if (valid_sq(p2) && p->board[p2]==pawn) return 1;
    int knight = by_side==0 ? KNIGHT : -KNIGHT;
    for (int i=0;i<8;i++) { int t=sq+knight_dirs[i]; if(valid_sq(t)&&p->board[t]==knight)return 1; }
    int king = by_side==0 ? KING : -KING;
    for (int i=0;i<8;i++) { int t=sq+king_dirs[i]; if(valid_sq(t)&&p->board[t]==king)return 1; }
    int bishop = by_side==0 ? BISHOP : -BISHOP;
    int rook = by_side==0 ? ROOK : -ROOK;
    int queen = by_side==0 ? QUEEN : -QUEEN;
    for (int i=0;i<4;i++) {
        for (int t=sq+bishop_dirs[i];valid_sq(t);t+=bishop_dirs[i]) {
            int x=p->board[t]; if(x) { if(x==bishop||x==queen)return 1; break; }
        }
        for (int t=sq+rook_dirs[i];valid_sq(t);t+=rook_dirs[i]) {
            int x=p->board[t]; if(x) { if(x==rook||x==queen)return 1; break; }
        }
    }
    return 0;
}
static int in_check(const Position *p, int side) {
    int k=find_king(p,side); return k>=0 && square_attacked(p,k,side^1);
}

static int same_move(Move a, Move b) { return a.from==b.from && a.to==b.to && a.promo==b.promo; }
static uint16_t encode_move(Move m) {
    return (uint16_t)(m.from | (m.to<<7) | (m.promo<<14));
}
static Move decode_move(uint16_t x) {
    Move m; m.from=x&127; m.to=(x>>7)&127; m.promo=(x>>14)&7; m.flags=0; return m;
}
static void add_move(Move *list, int *n, int from, int to, int promo, int flags) {
    if (*n >= MAX_MOVES) return;
    list[*n]=(Move){from,to,promo,flags}; (*n)++;
}
static void add_pawn_move(Move *list,int *n,int from,int to,int flags,int promote) {
    if (promote) {
        add_move(list,n,from,to,QUEEN,flags); add_move(list,n,from,to,ROOK,flags);
        add_move(list,n,from,to,BISHOP,flags); add_move(list,n,from,to,KNIGHT,flags);
    } else add_move(list,n,from,to,0,flags);
}

static int generate_pseudo(const Position *p, Move *list) {
    int n=0, side=p->side;
    for (int from=0;from<128;from++) {
        if (!valid_sq(from)) { from+=7; continue; }
        int pc=p->board[from]; if (!pc || color_of(pc)!=side) continue;
        int type=abs_i(pc), r=rank_of(from), f=file_of(from);
        if (type==PAWN) {
            int dir=side==0?-16:16, start=side==0?6:1, last=side==0?0:7;
            int one=from+dir;
            if (valid_sq(one) && !p->board[one]) {
                add_pawn_move(list,&n,from,one,0,rank_of(one)==last);
                int two=one+dir;
                if (r==start && !p->board[two]) add_move(list,&n,from,two,0,MF_DOUBLE);
            }
            int caps[2]={from+dir-1,from+dir+1};
            for (int i=0;i<2;i++) {
                int to=caps[i]; if (!valid_sq(to) || abs_i(file_of(to)-f)!=1) continue;
                if (p->board[to] && color_of(p->board[to])!=side)
                    add_pawn_move(list,&n,from,to,0,rank_of(to)==last);
                else if (to==p->ep && !p->board[to]) add_move(list,&n,from,to,0,MF_EP);
            }
        } else if (type==KNIGHT) {
            for (int i=0;i<8;i++) { int to=from+knight_dirs[i]; if(valid_sq(to)&&(!p->board[to]||color_of(p->board[to])!=side))add_move(list,&n,from,to,0,0); }
        } else if (type==KING) {
            for (int i=0;i<8;i++) { int to=from+king_dirs[i]; if(valid_sq(to)&&(!p->board[to]||color_of(p->board[to])!=side))add_move(list,&n,from,to,0,0); }
            int home=side==0?116:4, kr=side==0?WK:BK, qr=side==0?WQ:BQ;
            if (from==home && !in_check(p,side)) {
                if ((p->castle&kr) && p->board[home+3]==(side==0?ROOK:-ROOK) && !p->board[home+1] && !p->board[home+2]
                    && !square_attacked(p,home+1,side^1) && !square_attacked(p,home+2,side^1)) add_move(list,&n,from,home+2,0,MF_CASTLE);
                if ((p->castle&qr) && p->board[home-4]==(side==0?ROOK:-ROOK) && !p->board[home-1] && !p->board[home-2] && !p->board[home-3]
                    && !square_attacked(p,home-1,side^1) && !square_attacked(p,home-2,side^1)) add_move(list,&n,from,home-2,0,MF_CASTLE);
            }
        } else {
            const int *dirs=NULL; int count=0;
            if(type==BISHOP){dirs=bishop_dirs;count=4;} else if(type==ROOK){dirs=rook_dirs;count=4;}
            else { /* queen */
                for(int i=0;i<8;i++) { int d=king_dirs[i]; for(int to=from+d;valid_sq(to);to+=d) { if(!p->board[to])add_move(list,&n,from,to,0,0); else { if(color_of(p->board[to])!=side)add_move(list,&n,from,to,0,0); break; } } }
                continue;
            }
            for(int i=0;i<count;i++) for(int to=from+dirs[i];valid_sq(to);to+=dirs[i]) {
                if(!p->board[to])add_move(list,&n,from,to,0,0);
                else {if(color_of(p->board[to])!=side)add_move(list,&n,from,to,0,0);break;}
            }
        }
    }
    return n;
}

static void make_move(Position *p, Move m, Undo *u) {
    int moving=p->board[m.from], capture_sq=m.to;
    if (m.flags&MF_EP) capture_sq=m.to+(p->side==0?16:-16);
    u->castle=p->castle; u->ep=p->ep; u->halfmove=p->halfmove;
    u->captured=p->board[capture_sq]; u->capture_sq=capture_sq; u->hash=p->hash;
    p->hash ^= z_castle[p->castle&15]; if(p->ep>=0)p->hash^=z_ep[file_of(p->ep)]; p->hash^=z_side;
    p->hash ^= z_piece[pindex(moving)][m.from];
    if (u->captured) p->hash ^= z_piece[pindex(u->captured)][capture_sq];
    p->board[m.from]=0; if(m.flags&MF_EP)p->board[capture_sq]=0;
    int placed=m.promo?(p->side==0?m.promo:-m.promo):moving;
    p->board[m.to]=(int8_t)placed; p->hash ^= z_piece[pindex(placed)][m.to];
    if (m.flags&MF_CASTLE) {
        int rook_from,rook_to;
        if(m.to>m.from){rook_from=m.from+3;rook_to=m.from+1;} else {rook_from=m.from-4;rook_to=m.from-1;}
        int rook=p->board[rook_from]; p->board[rook_from]=0;p->board[rook_to]=(int8_t)rook;
        p->hash^=z_piece[pindex(rook)][rook_from]^z_piece[pindex(rook)][rook_to];
    }
    if (moving==KING) p->castle &= ~(WK|WQ);
    if (moving==-KING) p->castle &= ~(BK|BQ);
    if (m.from==112 || m.to==112) p->castle &= ~WQ;
    if (m.from==119 || m.to==119) p->castle &= ~WK;
    if (m.from==0 || m.to==0) p->castle &= ~BQ;
    if (m.from==7 || m.to==7) p->castle &= ~BK;
    p->ep=(m.flags&MF_DOUBLE)?(m.from+m.to)/2:-1;
    p->halfmove=(abs_i(moving)==PAWN || u->captured)?0:p->halfmove+1;
    if(p->side) p->fullmove++;
    p->side^=1;
    p->hash ^= z_castle[p->castle&15]; if(p->ep>=0)p->hash^=z_ep[file_of(p->ep)];
}
static void unmake_move(Position *p, Move m, const Undo *u) {
    p->side^=1;
    int moving=p->board[m.to];
    if(m.promo) moving=p->side==0?PAWN:-PAWN;
    p->board[m.from]=(int8_t)moving; p->board[m.to]=0;
    if(m.flags&MF_CASTLE) {
        int rook_from,rook_to;
        if(m.to>m.from){rook_from=m.from+3;rook_to=m.from+1;} else {rook_from=m.from-4;rook_to=m.from-1;}
        p->board[rook_from]=p->board[rook_to];p->board[rook_to]=0;
    }
    p->board[u->capture_sq]=(int8_t)u->captured;
    p->castle=u->castle;p->ep=u->ep;p->halfmove=u->halfmove;
    if(p->side) p->fullmove--;
    p->hash=u->hash;
}
static void make_null(Position *p, Undo *u) {
    u->castle=p->castle;u->ep=p->ep;u->halfmove=p->halfmove;u->hash=p->hash;
    if(p->ep>=0)p->hash^=z_ep[file_of(p->ep)];
    p->ep=-1;p->hash^=z_side;p->side^=1;p->halfmove++;
}
static void unmake_null(Position *p,const Undo *u) {
    p->side^=1;p->castle=u->castle;p->ep=u->ep;p->halfmove=u->halfmove;p->hash=u->hash;
}

static int move_is_capture(const Position *p, Move m) { return p->board[m.to]!=0 || (m.flags&MF_EP); }
static int legal_after_move(Position *p, Move m, Undo *u, int side) {
    make_move(p,m,u); int ok=!in_check(p,side); return ok;
}
static int move_score(const Position *p, Move m, Move ttmove, int has_tt, int ply) {
    if(has_tt&&same_move(m,ttmove))return 2000000;
    int victim=p->board[m.to]; if(m.flags&MF_EP)victim=p->side==0?-PAWN:PAWN;
    if(victim || m.promo) return 1000000 + (victim?piece_value[abs_i(victim)]:0)*16 - piece_value[abs_i(p->board[m.from])] + (m.promo?piece_value[m.promo]:0);
    if(ply<MAX_PLY) {
        if(killer_valid[ply][0]&&same_move(m,killers[ply][0]))return 900000;
        if(killer_valid[ply][1]&&same_move(m,killers[ply][1]))return 850000;
    }
    return history_score[p->side][m.from][m.to];
}
static void sort_moves(const Position *p,Move *moves,int n,Move ttmove,int has_tt,int ply) {
    int scores[MAX_MOVES];
    for(int i=0;i<n;i++)scores[i]=move_score(p,moves[i],ttmove,has_tt,ply);
    for(int i=1;i<n;i++) { Move m=moves[i];int sc=scores[i],j=i-1;while(j>=0&&scores[j]<sc){moves[j+1]=moves[j];scores[j+1]=scores[j];j--;}moves[j+1]=m;scores[j+1]=sc; }
}
static int is_draw(const Position *p,int ply,int null_path) {
    if(p->halfmove>=100)return 1;
    if(null_path)return 0;
    for(int i=ply-2;i>=0;i-=2)if(rep_hash[i]==p->hash)return 1;
    return 0;
}
static int insufficient(const Position *p) {
    int minors=0, bishops=0, bishop_color=-1;
    for(int s=0;s<128;s++)if(valid_sq(s)&&p->board[s]) {
        int t=abs_i(p->board[s]);if(t==PAWN||t==ROOK||t==QUEEN)return 0;
        if(t==KNIGHT||t==BISHOP)minors++;
        if(t==BISHOP){int c=(rank_of(s)+file_of(s))&1;if(bishop_color<0)bishop_color=c;else if(c!=bishop_color)bishop_color=2;bishops++;}
    }
    return minors<=1 || (bishops==minors && bishop_color!=2);
}

static int evaluate(const Position *p) {
    int mg[2]={0,0}, eg[2]={0,0}, phase=0;
    int pawn_files[2][8]={{0}}, pawn_sq[2][16], pawn_n[2]={0};
    for(int s=0;s<128;s++)if(valid_sq(s)&&p->board[s]) {
        int pc=p->board[s],side=color_of(pc),type=abs_i(pc),r=rank_of(s),f=file_of(s);
        int rr=side==0?7-r:r, center=7-(abs_i(2*f-7)+abs_i(2*r-7))/2;
        int val=piece_value[type], mg_bonus=0, eg_bonus=0;
        if(type==PAWN) {
            pawn_files[side][f]++; if(pawn_n[side]<16)pawn_sq[side][pawn_n[side]++]=s;
            int central_file=(f>=2&&f<=5);
            mg_bonus=rr*(central_file?11:7)+center*4;
            eg_bonus=rr*(central_file?15:11)+center*4;
        } else if(type==KNIGHT) {mg_bonus=center*7-8;eg_bonus=center*5;}
        else if(type==BISHOP) {mg_bonus=center*4;eg_bonus=center*4;}
        else if(type==ROOK) {mg_bonus=(rr==6?12:0);eg_bonus=(rr==6?15:0);}
        else if(type==QUEEN) {mg_bonus=center*2;eg_bonus=center*3;}
        else if(type==KING) {mg_bonus=-center*5;eg_bonus=center*7;}
        mg[side]+=val+mg_bonus;eg[side]+=val+eg_bonus;phase+=phase_value[type];
    }
    for(int side=0;side<2;side++) {
        for(int f=0;f<8;f++)if(pawn_files[side][f]>1)mg[side]-=12*(pawn_files[side][f]-1),eg[side]-=10*(pawn_files[side][f]-1);
        for(int i=0;i<pawn_n[side];i++) {
            int s=pawn_sq[side][i],f=file_of(s),r=rank_of(s),rr=side==0?7-r:r;
            int isolated=(f==0||pawn_files[side][f-1]==0)&&(f==7||pawn_files[side][f+1]==0);
            if(isolated){mg[side]-=13;eg[side]-=10;}
            int passed=1;
            for(int j=0;j<pawn_n[side^1];j++) {
                int e=pawn_sq[side^1][j],ef=file_of(e),er=rank_of(e);
                if(abs_i(ef-f)<=1 && (side==0?er<r:er>r)){passed=0;break;}
            }
            if(passed){mg[side]+=rr*rr*2;eg[side]+=rr*rr*5;}
        }
        int bishops=0;for(int s=0;s<128;s++)if(valid_sq(s)&&p->board[s]==(side==0?BISHOP:-BISHOP))bishops++;
        if(bishops>=2){mg[side]+=28;eg[side]+=35;}
    }
    /* King shelter: reward friendly pawns on the king's forward neighboring files. */
    for(int side=0;side<2;side++) {
        int k=find_king(p,side);if(k<0)continue;int f=file_of(k),r=rank_of(k),dir=side==0?-1:1,shield=0;
        for(int df=-1;df<=1;df++) {int ff=f+df,rr=r+dir;if(ff>=0&&ff<8&&rr>=0&&rr<8&&p->board[rr*16+ff]==(side==0?PAWN:-PAWN))shield++;}
        mg[side]+=shield*3;
    }
    if(phase>24)phase=24;
    int score=((mg[0]-mg[1])*phase+(eg[0]-eg[1])*(24-phase))/24;
    score += p->side==0?10:-10;
    return p->side==0?score:-score;
}

static int score_to_tt(int score,int ply) { if(score>MATE-256)return score+ply;if(score<-MATE+256)return score-ply;return score; }
static int score_from_tt(int score,int ply) { if(score>MATE-256)return score-ply;if(score<-MATE+256)return score+ply;return score; }
static int time_expired(void) {
    if(stopped)return 1;
    if((nodes&255)==0 && now_ms()>=deadline){stopped=1;return 1;}
    return 0;
}

static int qsearch(Position *p,int alpha,int beta,int ply,int null_path) {
    nodes++; if(time_expired())return evaluate(p);
    if(ply>=MAX_PLY-1)return evaluate(p);
    if(is_draw(p,ply,null_path)||insufficient(p))return 0;
    int check=in_check(p,p->side), stand=-INF;
    if(!check) {
        stand=evaluate(p);if(stand>=beta)return stand;if(stand>alpha)alpha=stand;
    }
    Move moves[MAX_MOVES];int n=generate_pseudo(p,moves),legal=0;
    sort_moves(p,moves,n,(Move){0},0,ply);
    for(int i=0;i<n;i++) {
        Move m=moves[i];int cap=move_is_capture(p,m);
        if(!check&&!cap&&!m.promo)continue;
        if(!check&&cap&&!m.promo) {
            int victim=p->board[m.to];if(m.flags&MF_EP)victim=p->side==0?-PAWN:PAWN;
            if(victim && stand+piece_value[abs_i(victim)]+180<alpha)continue;
        }
        Undo u;int side=p->side;if(!legal_after_move(p,m,&u,side)) {unmake_move(p,m,&u);continue;}
        legal++;if(ply+1<MAX_PLY)rep_hash[ply+1]=p->hash;
        int score=-qsearch(p,-beta,-alpha,ply+1,null_path);
        unmake_move(p,m,&u);if(stopped)return alpha;
        if(score>=beta)return score;
        if(score>alpha)alpha=score;
    }
    if(check&&!legal)return -MATE+ply;
    return alpha;
}

static int search(Position *p,int depth,int alpha,int beta,int ply,int allow_null,int null_path) {
    nodes++;if(time_expired())return evaluate(p);
    if(ply>=MAX_PLY-1)return evaluate(p);
    if(is_draw(p,ply,null_path)||insufficient(p))return 0;
    int check=in_check(p,p->side);
    if(depth<=0)return qsearch(p,alpha,beta,ply,null_path);
    if(check&&depth<MAX_PLY-ply-2)depth++;
    int alpha0=alpha;
    TTEntry *te=&tt[p->hash&(TT_SIZE-1)];Move ttmove={0};int has_tt=0;
    if(te->key==p->hash) {
        ttmove=decode_move(te->move);has_tt=te->move!=0;
        if(te->depth>=depth) {
            int v=score_from_tt(te->score,ply);
            if(te->flag==TT_EXACT)return v;
            if(te->flag==TT_ALPHA&&v<=alpha)return v;
            if(te->flag==TT_BETA&&v>=beta)return v;
        }
    }
    if(allow_null&&!check&&depth>=3&&p->halfmove<98) {
        int nonpawn=0;for(int s=0;s<128;s++)if(valid_sq(s)&&p->board[s]&&color_of(p->board[s])==p->side&&abs_i(p->board[s])>PAWN&&abs_i(p->board[s])<KING){nonpawn=1;break;}
        if(nonpawn) {
            Undo u;make_null(p,&u);int reduction=2+depth/5;
            int score=-search(p,depth-1-reduction,-beta,-beta+1,ply+1,0,1);unmake_null(p,&u);
            if(stopped)return score;
            if(score>=beta)return score;
        }
    }
    Move moves[MAX_MOVES];int n=generate_pseudo(p,moves);sort_moves(p,moves,n,ttmove,has_tt,ply);
    int legal=0,best=-INF;Move best_move={0};
    for(int i=0;i<n;i++) {
        Move m=moves[i];Undo u;int side=p->side;
        if(!legal_after_move(p,m,&u,side)){unmake_move(p,m,&u);continue;}
        legal++;if(ply+1<MAX_PLY)rep_hash[ply+1]=p->hash;
        int quiet=!move_is_capture(p,m)&&!m.promo,score;
        if(legal==1) score=-search(p,depth-1,-beta,-alpha,ply+1,1,null_path);
        else {
            int reduce=0;
            if(quiet&&!check&&depth>=3&&legal>=4) {
                reduce=(int)(0.7+0.45*(double)depth*(double)legal/10.0);
                if(reduce>depth-2)reduce=depth-2;
            }
            score=-search(p,depth-1-reduce,-alpha-1,-alpha,ply+1,1,null_path);
            if(!stopped&&reduce&&score>alpha)score=-search(p,depth-1,-alpha-1,-alpha,ply+1,1,null_path);
            if(!stopped&&score>alpha&&score<beta)score=-search(p,depth-1,-beta,-alpha,ply+1,1,null_path);
        }
        unmake_move(p,m,&u);if(stopped)return alpha;
        if(score>best){best=score;best_move=m;}
        if(score>alpha)alpha=score;
        if(alpha>=beta) {
            if(quiet&&ply<MAX_PLY) {
                if(!killer_valid[ply][0]||!same_move(killers[ply][0],m)) {killers[ply][1]=killers[ply][0];killer_valid[ply][1]=killer_valid[ply][0];killers[ply][0]=m;killer_valid[ply][0]=1;}
                int *h=&history_score[side][m.from][m.to];*h+=depth*depth;if(*h>500000)*h=500000;
            }
            break;
        }
    }
    if(!legal)return check?-MATE+ply:0;
    if(best_move.from||best_move.to||best_move.promo) {
        te->key=p->hash;te->depth=(int8_t)depth;te->score=(int16_t)score_to_tt(best,ply);te->age=(int8_t)tt_age;
        te->flag=best<=alpha0?TT_ALPHA:(best>=beta?TT_BETA:TT_EXACT);te->move=encode_move(best_move);
    }
    return best;
}

static int root_search(Position *p,int depth,int alpha,int beta,Move *out) {
    int alpha0=alpha;
    Move moves[MAX_MOVES];int n=generate_pseudo(p,moves);TTEntry *te=&tt[p->hash&(TT_SIZE-1)];
    Move ttmove={0};int has_tt=te->key==p->hash&&te->move!=0;if(has_tt)ttmove=decode_move(te->move);
    sort_moves(p,moves,n,ttmove,has_tt,0);
    int legal=0,best=-INF;Move bestmove={0};
    for(int i=0;i<n;i++) {
        Move m=moves[i];Undo u;if(!legal_after_move(p,m,&u,p->side)){unmake_move(p,m,&u);continue;}
        legal++;rep_hash[1]=p->hash;int score;
        if(legal==1)score=-search(p,depth-1,-beta,-alpha,1,1,0);
        else {
            score=-search(p,depth-1,-alpha-1,-alpha,1,1,0);
            if(!stopped&&score>alpha&&score<beta)score=-search(p,depth-1,-beta,-alpha,1,1,0);
        }
        unmake_move(p,m,&u);if(stopped)return best;
        if(score>best){best=score;bestmove=m;}
        if(score>alpha)alpha=score;
        if(alpha>=beta)break;
    }
    if(legal&&bestmove.from>=0){*out=bestmove;te->key=p->hash;te->depth=(int8_t)depth;te->score=(int16_t)score_to_tt(best,0);te->flag=best<=alpha0?TT_ALPHA:(best>=beta?TT_BETA:TT_EXACT);te->move=encode_move(bestmove);}
    return legal?best:0;
}

static void move_to_uci(Move m,char *out) {
    square_name(m.from,out);square_name(m.to,out+2);
    if(m.promo){out[4]=m.promo==QUEEN?'q':m.promo==ROOK?'r':m.promo==BISHOP?'b':'n';out[5]=0;}else out[4]=0;
}
static Move choose_move(Position *p,int depth,int budget) {
    Move pseudo[MAX_MOVES],fallback={0};int n=generate_pseudo(p,pseudo),got=0;
    for(int i=0;i<n;i++){Undo u;if(legal_after_move(p,pseudo[i],&u,p->side)){fallback=pseudo[i];got=1;unmake_move(p,pseudo[i],&u);break;}unmake_move(p,pseudo[i],&u);}
    if(!got)return (Move){0,0,0,0};
    memset(history_score,0,sizeof(history_score));memset(killer_valid,0,sizeof(killer_valid));
    nodes=0;stopped=0;tt_age++;max_depth=depth;if(max_depth<1)max_depth=1;if(max_depth>32)max_depth=32;
    deadline=now_ms()+(budget<20?20:budget>900?900:budget);
    rep_hash[0]=p->hash;Move best=fallback;
    for(int d=1;d<=max_depth;d++) {
        int alpha=-INF,beta=INF;
        if(d>=4) {alpha=-INF;beta=INF;}
        Move candidate=best;int score=root_search(p,d,alpha,beta,&candidate);
        if(stopped)break;
        best=candidate;
        if(abs_i(score)>MATE-100)break;
        if(now_ms()>=deadline)break;
    }
    return best;
}

int main(void) {
    init_zobrist();
    char line[1024];
    while(fgets(line,sizeof(line),stdin)) {
        char *tab1=strchr(line,'\t');if(!tab1){puts("0000");fflush(stdout);continue;}
        *tab1++='\0';char *tab2=strchr(tab1,'\t');if(!tab2){puts("0000");fflush(stdout);continue;}
        *tab2++='\0';int depth=atoi(tab1),budget=atoi(tab2);
        Position p;if(!parse_fen(&p,line)){puts("0000");fflush(stdout);continue;}
        Move best=choose_move(&p,depth,budget);char uci[8];move_to_uci(best,uci);puts(uci);fflush(stdout);
    }
    return 0;
}
