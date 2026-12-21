// Legal move generation regression tests (standard perft positions).
#include "kpk.h"
#include <assert.h>

static uint64_t perft(const Board *b,int depth) {
    if (!depth) return 1;
    Move moves[MAX_MOVES];
    int n=generate(b,moves,false);
    uint64_t total=0;
    for (int i=0;i<n;i++) {
        Board next;
        if (play(b,&next,moves[i])) total+=perft(&next,depth-1);
    }
    return total;
}
int main(void) {
    board_init();
    kpk_init();
    unsigned wins=0;
    for (unsigned i=0;i<sizeof kpk;i++) wins+=((uint8_t *)kpk)[i]!=0;
    printf("KPK wins: %u\n",wins);
    assert(wins==222564);
    Board ending;
    assert(parse(&ending,"8/k7/8/KP6/8/8/8/8 w - -"));
    assert(kpk_score(&ending)==0);
    assert(parse(&ending,"8/4P3/4K3/8/8/8/5k2/8 w - -"));
    assert(kpk_score(&ending)>0);
    const struct { const char *fen; int depth; uint64_t expected; } cases[]={
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",5,4865609},
        {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -",4,4085603},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -",5,674624},
        {"r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq -",4,422333},
        {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ -",4,2103487},
        {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - -",4,3894594}
    };
    for (unsigned i=0;i<sizeof cases/sizeof *cases;i++) {
        Board b;
        assert(parse(&b,cases[i].fen));
        uint64_t total=perft(&b,cases[i].depth);
        printf("perft %u: %llu\n",i+1,(unsigned long long)total);
        if (total!=cases[i].expected) return 1;
    }
}
