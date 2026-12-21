#pragma once
#include "board.h"

// Short hand-written repertoire. Earlier lines win at common positions.
// Keys include side, castling rights and capturable en passant squares.
static const char *const lines[]={
    // Open Sicilian, Najdorf and Classical
    "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 c1e3 e7e5 d4b3 c8e6 f2f3 f8e7 d1d2 e8g8 e1c1 b8d7",
    "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 b8c6 c1g5 e7e6 d1d2 a7a6 e1c1 c8d7 f2f4",
    "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 g7g6 c1e3 f8g7 f2f3 e8g8 d1d2 b8c6 f1c4 c8d7 e1c1",
    "e2e4 c7c5 g1f3 d7d6 f1b5 c8d7 b5d7 d8d7 e1g1 b8c6 c2c3 g8f6 f1e1",
    "e2e4 c7c5 g1f3 b8c6 f1b5 g7g6 b5c6 d7c6 d2d3 f8g7 h2h3 g8f6 e1g1",
    "e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 b1c3 d8c7 c1e3 a7a6 d1f3",
    "e2e4 c7c5 b1c3 b8c6 g1f3 g7g6 d2d4 c5d4 f3d4 f8g7 c1e3",
    "e2e4 c7c5 f1c4 e7e6 g1f3 d7d5 e4d5 e6d5 c4b5 c8d7",
    "e2e4 c7c5 c2c3 g8f6 e4e5 f6d5 d2d4 c5d4 g1f3 b8c6 c3d4 d7d6",
    "e2e4 c7c5 d2d4 c5d4 c2c3 g8f6 e4e5 f6d5",
    // Spanish, Petroff and major semi-open defenses
    "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 e8g8 a2a4",
    "e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 d2d3 f8c5 c2c3 e8g8 e1g1 d7d6 f1e1",
    "e2e4 e7e5 g1f3 g8f6 f3e5 d7d6 e5f3 f6e4 d2d4 d6d5 f1d3 f8e7 e1g1",
    "e2e4 e7e5 g1f3 d7d6 d2d4 e5d4 f3d4 g8f6 b1c3",
    "e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 e4e5 f6d7 f2f4 c7c5 g1f3 b8c6 c1e3",
    "e2e4 e7e6 d2d4 d7d5 b1c3 f8b4 e4e5 c7c5 a2a3 b4c3 b2c3 g8e7 d1g4",
    "e2e4 c7c6 d2d4 d7d5 e4e5 c8f5 g1f3 e7e6 f1e2 c6c5 c1e3",
    "e2e4 d7d5 e4d5 d8d5 b1c3 d5a5 d2d4 g8f6 g1f3 c7c6 f1c4",
    "e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 c1e3 f8g7 d1d2 e8g8 e1c1",
    "e2e4 g7g6 d2d4 f8g7 b1c3 d7d6 c1e3",
    // Queen pawn, London and flank openings
    "d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 f1d3 d7d5 g1f3 c7c5 e1g1 b8c6",
    "d2d4 g8f6 c2c4 e7e6 g1f3 d7d5 b1c3 f8e7 c1g5 e8g8 e2e3 h7h6 g5h4 b7b6",
    "d2d4 g8f6 c2c4 e7e6 g2g3 d7d5 f1g2 f8e7 g1f3 e8g8 e1g1 d5c4",
    "d2d4 g8f6 g1f3 d7d5 c1f4 c7c5 e2e3 b8c6 c2c3 d8b6 d1b3 c5c4",
    "d2d4 g8f6 c1f4 d7d5 e2e3 c7c5 c2c3 b8c6 b1d2 c8f5",
    "d2d4 g8f6 b1c3 d7d5 c1f4 c7c5 e2e3 b8c6",
    "c2c4 e7e5 b1c3 g8f6 g2g3 d7d5 c4d5 f6d5 f1g2 d5b6 g1f3 b8c6",
    "g1f3 d7d5 d2d4 g8f6 c2c4 e7e6",
    "b1c3 d7d5 e2e4 d5d4 c3e2 e7e5",
    "g2g3 d7d5 f1g2 e7e5 d2d3 g8f6",
    "b2b3 e7e5 c1b2 b8c6 e2e3 g8f6"
};
static struct { BB key; Move move; } book[512];
static int book_size;
static Move book_move(BB key) {
    for (int i=0;i<book_size;i++) if (book[i].key==key) return book[i].move;
    return 0;
}
static void book_init(void) {
    Board start;
    parse(&start,"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    for (unsigned i=0;i<sizeof lines/sizeof *lines;i++) {
        Board b=start;
        for (const char *p=lines[i];*p;p+=4) {
            if (*p==' ') p++;
            Move m=MOVE(p[0]-'a'+8*(p[1]-'1'),p[2]-'a'+8*(p[3]-'1'));
            Board next;
            Move moves[MAX_MOVES];
            int n=generate(&b,moves,false);
            while (n && moves[n-1]!=m) n--;
            if (!n || !play(&b,&next,m)) break;
            if (!book_move(b.key) && book_size<512) {
                book[book_size].key=b.key;
                book[book_size++].move=m;
            }
            b=next;
        }
    }
}
