#pragma once
#include "board.h"

// Exact K+P v K. Normalize the pawn to White. Solve one pawn location at
// a time, from the seventh rank back. Each bit in a frontier represents a
// defending king square. Only states provably winning are added, so cycles,
// stalemate and positions leading to the pawn's capture remain draws.
static uint8_t kpk[48][64][2][64];
static BB neighbors(BB x) {
    BB sides=adjacent(x);
    return sides | ((sides|x)<<8) | ((sides|x)>>8);
}
static void kpk_init(void) {
    BB wins[48][64][2]={0};
    for (int p=55;p>=8;p--) {
        BB (*win)[2]=wins[p-8];
        for (int round=1;;round++) {
            bool updated=false;
            for (int w=0;w<64;w++) {
                if (p==w) continue;
                BB invalid=king[w]|BIT(w)|BIT(p), checks=pawn[WHITE][p];
                BB good=0, dest=king[w]&~BIT(p);
                while (dest) good|=win[pop(&dest)][BLACK];
                if (w!=p+8) {
                    if (p>=48) {
                        // Either Q or R can promote without stalemate if the
                        // new piece cannot immediately be taken.
                        good|=~(BIT(p+8)|((king[w]&BIT(p+8))?0:king[p+8]));
                    } else {
                        good|=wins[p][w][BLACK];
                        if (p<16 && w!=p+16) good|=wins[p+8][w][BLACK]&~BIT(p+8);
                    }
                }
                BB add=good&~(invalid|checks|win[w][WHITE]);
                win[w][WHITE]|=add;
                updated|=add!=0;
                while (add) kpk[p-8][w][WHITE][pop(&add)]=round;
            }
            for (int w=0;w<64;w++) {
                if (p==w) continue;
                BB legal=~(king[w]|BIT(w)|pawn[WHITE][p]);
                BB valid=~(king[w]|BIT(w)|BIT(p));
                BB active=neighbors(legal)|pawn[WHITE][p];
                BB add=valid&active&~neighbors(legal&~win[w][WHITE])&~win[w][BLACK];
                win[w][BLACK]|=add;
                updated|=add!=0;
                while (add) kpk[p-8][w][BLACK][pop(&add)]=round;
            }
            if (!updated) break;
        }
    }
}
static int kpk_score(const Board *b) {
    int c=PIECES(b,BLACK,PAWN)!=0;
    int p=REL(c,first(b->piece[PAWN])), w=REL(c,b->king[c]), k=REL(c,b->king[c^1]);
    int rounds=kpk[p-8][w][c^b->turn][k];
    if (!rounds) return 0;
    int win=640+32*RANK(p)-rounds;
    return c==b->turn?win:-win;
}
