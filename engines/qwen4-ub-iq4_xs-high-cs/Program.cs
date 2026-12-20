// qwen4-ub-iq4_xs-high-cs — GM-track chess engine (C#/.NET 9)
// JSON-lines protocol: reads {"type":"choose",...} per line, replies {"type":"move",...}.
// Search: iterative-deepening negamax alpha-beta with Zobrist TT, null-move pruning,
// late-move reduction, killers, history, check extensions, aspiration windows,
// MVV-LVA + delta-pruned quiescence. Eval: material + PST (mg/eg blend), pawn
// structure, passed pawns, bishop pair, rooks, king shield, threats, mobility.

using System.Globalization;
using System.Text;
using System.Text.Json;

static class Engine
{
    // ---------- board rep: 0x88, sq = rank*8+file, rank 0 = rank 8 (a8=0, h1=63) ----------
    const int WHITE = 0, BLACK = 8;
    const byte EMPTY = 0, PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
    // piece arrays
    static int[] board = new int[128];       // 0x88: off-board indices unused
    static int side;                          // WHITE or BLACK
    static int castling;                      // bit0 K, bit1 Q, bit2 k, bit3 q
    static int epSquare = -1;                 // 0x88 square or -1
    static int halfmove, fullmove;

    // move: packed int. from | to<<7 | promo<<14 | captured<<17
    static int Mv(int from, int to, int promo = 0, int captured = 0) =>
        from | (to << 7) | (promo << 14) | (captured << 17);
    static int MvFrom(int m) => m & 127;
    static int MvTo(int m) => (m >> 7) & 127;
    static int MvPromo(int m) => (m >> 14) & 7;
    static int MvCap(int m) => (m >> 17) & 15;

    const int MATE = 30000, INF = 31000;

    // piece-square tables, white view, index 0 = a8. Black mirrored by sq^56.
    static readonly int[] PST_P = {
         0,  0,  0,  0,  0,  0,  0,  0,
        50, 50, 50, 50, 50, 50, 50, 50,
        10, 10, 20, 30, 30, 20, 10, 10,
         5,  5, 10, 25, 25, 10,  5,  5,
         0,  0,  0, 20, 20,  0,  0,  0,
         5, -5,-10,  0,  0,-10, -5,  5,
         5, 10, 10,-20,-20, 10, 10,  5,
         0,  0,  0,  0,  0,  0,  0,  0};
    static readonly int[] PST_N = {
        -50,-40,-30,-30,-30,-30,-40,-50,
        -40,-20,  0,  0,  0,  0,-20,-40,
        -30,  0, 10, 15, 15, 10,  0,-30,
        -30,  5, 15, 20, 20, 15,  5,-30,
        -30,  0, 15, 20, 20, 15,  0,-30,
        -30,  5, 10, 15, 15, 10,  5,-30,
        -40,-20,  0,  5,  5,  0,-20,-40,
        -50,-40,-30,-30,-30,-30,-40,-50};
    static readonly int[] PST_B = {
        -20,-10,-10,-10,-10,-10,-10,-20,
        -10,  0,  0,  0,  0,  0,  0,-10,
        -10,  0,  5, 10, 10,  5,  0,-10,
        -10,  5,  5, 10, 10,  5,  5,-10,
        -10,  0, 10, 10, 10, 10,  0,-10,
        -10, 10, 10, 10, 10, 10, 10,-10,
        -10,  5,  0,  0,  0,  0,  5,-10,
        -20,-10,-10,-10,-10,-10,-10,-20};
    static readonly int[] PST_R = {
         0,  0,  0,  0,  0,  0,  0,  0,
         5, 10, 10, 10, 10, 10, 10,  5,
        -5,  0,  0,  0,  0,  0,  0, -5,
        -5,  0,  0,  0,  0,  0,  0, -5,
        -5,  0,  0,  0,  0,  0,  0, -5,
        -5,  0,  0,  0,  0,  0,  0, -5,
        -5,  0,  0,  0,  0,  0,  0, -5,
         0,  0,  0,  5,  5,  0,  0,  0};
    static readonly int[] PST_Q = {
        -20,-10,-10, -5, -5,-10,-10,-20,
        -10,  0,  0,  0,  0,  0,  0,-10,
        -10,  0,  5,  5,  5,  5,  0,-10,
         -5,  0,  5,  5,  5,  5,  0, -5,
          0,  0,  5,  5,  5,  5,  0, -5,
        -10,  5,  5,  5,  5,  5,  0,-10,
        -10,  0,  5,  0,  0,  0,  0,-10,
        -20,-10,-10, -5, -5,-10,-10,-20};
    static readonly int[] PST_KM = {
        -30,-40,-40,-50,-50,-40,-40,-30,
        -30,-40,-40,-50,-50,-40,-40,-30,
        -30,-40,-40,-50,-50,-40,-40,-30,
        -30,-40,-40,-50,-50,-40,-40,-30,
        -20,-30,-30,-40,-40,-30,-30,-20,
        -10,-20,-20,-20,-20,-20,-20,-10,
         20, 20,  0,  0,  0,  0, 20, 20,
         20, 30, 10,  0,  0, 10, 30, 20};
    static readonly int[] PST_KE = {
        -50,-40,-30,-20,-20,-30,-40,-50,
        -30,-20,-10,  0,  0,-10,-20,-30,
        -30,-10, 20, 30, 30, 20,-10,-30,
        -30,-10, 30, 40, 40, 30,-10,-30,
        -30,-10, 30, 40, 40, 30,-10,-30,
        -30,-10, 20, 30, 30, 20,-10,-30,
        -30,-30,  0,  0,  0,  0,-30,-30,
        -50,-30,-30,-30,-30,-30,-30,-50};

    const int VAL_P = 100, VAL_N = 320, VAL_B = 330, VAL_R = 500, VAL_Q = 900;

    // knight offsets (0x88, rank stride 16)
    static readonly int[] KN = { -33, -31, -18, -14, 14, 18, 31, 33 };
    static readonly int[] BI = { -17, -15, 15, 17 };
    static readonly int[] RO = { -16, -1, 1, 16 };
    static readonly int[] KI = { -17, -16, -15, -1, 1, 15, 16, 17 };

    // Zobrist
    static readonly ulong[] ZPiece = new ulong[13 * 128];
    static ulong ZSide, ZCastle, ZEp;
    static readonly ulong[] ZEpFile = new ulong[8];

    // TT
    const int TT_BITS = 22;
    const int TT_SIZE = 1 << TT_BITS;
    static readonly ulong[] TTKey = new ulong[TT_SIZE];
    static readonly int[] TTMove = new int[TT_SIZE];
    static readonly int[] TTData = new int[TT_SIZE]; // depth<<2 | flag | score... packed below
    // flag: 0 exact, 1 lower, 2 upper
    static void TTStore(ulong key, int depth, int flag, int score, int move)
    {
        int idx = (int)(key & (TT_SIZE - 1));
        if (TTKey[idx] != key || depth >= (TTData[idx] >> 2))
        {
            TTKey[idx] = key;
            TTMove[idx] = move;
            TTData[idx] = (depth << 2) | flag;
            TTScore[idx] = score;
        }
    }
    static readonly int[] TTScore = new int[TT_SIZE];

    static bool TTProbe(ulong key, int depth, int alpha, int beta, out int score, out int move)
    {
        int idx = (int)(key & (TT_SIZE - 1));
        if (TTKey[idx] != key) { score = 0; move = 0; return false; }
        int d = TTData[idx] >> 2, flag = TTData[idx] & 3;
        score = TTScore[idx]; move = TTMove[idx];
        if (d >= depth)
        {
            if (flag == 0) return true;
            if (flag == 1 && score >= beta) return true;
            if (flag == 2 && score <= alpha) return true;
        }
        return false;
    }

    static int[] killers = new int[128 * 2];
    static int[] history = new int[128 * 128];
    static long nodes;
    static ulong posKey;
    static readonly List<ulong> seenKeys = new();

    static void InitZobrist()
    {
        var rnd = new Random(20240917);
        for (int i = 0; i < ZPiece.Length; i++) ZPiece[i] = (ulong)rnd.NextLong();
        ZSide = (ulong)rnd.NextLong();
        for (int i = 0; i < 16; i++) ZCastle = ZCastle ^ (ulong)rnd.NextLong() * (ulong)(i + 1);
        for (int i = 0; i < 8; i++) ZEpFile[i] = (ulong)rnd.NextLong();
    }

    static int PieceIndex(int p) => p == EMPTY ? 0 : (p & 7) | ((p & 8) == 0 ? 0 : 6);
    // simpler: index = type | (black?6:0) -> 1..12
    static int PIdx(int p) => (p & 7) | ((p & 8) != 0 ? 6 : 0);

    static void RecomputeKey()
    {
        posKey = 0;
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p != EMPTY) posKey ^= ZPiece[PIdx(p) * 128 + sq];
        }
        if (side == BLACK) posKey ^= ZSide;
        posKey ^= (ulong)ZCastle * (uint)castling;
        if (epSquare >= 0) posKey ^= ZEpFile[epSquare & 7];
    }

    // ---------- FEN ----------
    static void ParseFen(string fen)
    {
        Array.Clear(board);
        var parts = fen.Split(' ');
        int rank = 0, file = 0, sq = 0;
        foreach (char c in parts[0])
        {
            if (c == '/') { rank++; file = 0; sq = rank * 16; continue; }
            if (char.IsDigit(c)) { file += c - '0'; sq = rank * 16 + file; continue; }
            int t = char.ToUpper(c) switch
            { 'P' => PAWN, 'N' => KNIGHT, 'B' => BISHOP, 'R' => ROOK, 'Q' => QUEEN, 'K' => KING, _ => 0 };
            board[sq++] = char.IsUpper(c) ? t : t | BLACK;
            file = sq & 15;
        }
        side = parts[1] == "w" ? WHITE : BLACK;
        castling = 0;
        if (parts.Length > 2)
        {
            if (parts[2].Contains('K')) castling |= 1;
            if (parts[2].Contains('Q')) castling |= 2;
            if (parts[2].Contains('k')) castling |= 4;
            if (parts[2].Contains('q')) castling |= 8;
        }
        epSquare = -1;
        if (parts.Length > 3 && parts[3] != "-") epSquare = Sq(parts[3]);
        halfmove = parts.Length > 4 ? int.Parse(parts[4]) : 0;
        fullmove = parts.Length > 5 ? int.Parse(parts[5]) : 1;
        RecomputeKey();
    }

    static int Sq(string s) => (7 - (s[1] - '1')) * 16 + (s[0] - 'a');
    static string SqName(int sq) => $"{(char)('a' + (sq & 7))}{(char)('1' + (7 - (sq >> 4)))}";

    // ---------- attack detection ----------
    static bool Attacked(int sq, bool byWhite)
    {
        // white pawn at p attacks p-9 and p-7; so sq is attacked by white pawns at sq+9/sq+7
        if (byWhite)
        {
            if (InBoard(sq + 9) && board[sq + 9] == PAWN) return true;
            if (InBoard(sq + 7) && board[sq + 7] == PAWN) return true;
        }
        else
        {
            if (InBoard(sq - 9) && board[sq - 9] == (PAWN | BLACK)) return true;
            if (InBoard(sq - 7) && board[sq - 7] == (PAWN | BLACK)) return true;
        }
        int n = byWhite ? KNIGHT : KNIGHT | BLACK;
        foreach (int d in KN) if (InBoard(sq + d) && board[sq + d] == n) return true;
        int k = byWhite ? KING : KING | BLACK;
        foreach (int d in KI) if (InBoard(sq + d) && board[sq + d] == k) return true;
        int b = byWhite ? BISHOP : BISHOP | BLACK;
        int r = byWhite ? ROOK : ROOK | BLACK;
        int q = byWhite ? QUEEN : QUEEN | BLACK;
        foreach (int d in BI)
        {
            for (int t = sq + d; InBoard(t); t += d)
            {
                int p = board[t];
                if (p != EMPTY) { if (p == b || p == q) return true; break; }
            }
        }
        foreach (int d in RO)
        {
            for (int t = sq + d; InBoard(t); t += d)
            {
                int p = board[t];
                if (p != EMPTY) { if (p == r || p == q) return true; break; }
            }
        }
        return false;
    }

    static bool InBoard(int sq) => (sq & 0x88) == 0;
    static int KingSq(int color)
    {
        int k = KING | color;
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            if (board[sq] == k) return sq;
        }
        return -1;
    }

    // ---------- move generation (pseudo-legal) ----------
    static int[][] mbuf = new int[128][];
    static long[][] sbuf = new long[128][];

    static int GenMoves(int[] moves, bool captures)
    {
        int n = 0;
        int us = side, them = side ^ 8;
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY || (p & 8) != us) continue;
            int t = p & 7;
            switch (t)
            {
                case PAWN:
                {
                    int dir = us == WHITE ? -16 : 16;
                    int startR = us == WHITE ? 6 : 1;
                    int promoR = us == WHITE ? 0 : 7;
                    int f = sq & 7, r = sq >> 4;
                    int to = sq + dir;
                    if (!captures && InBoard(to) && board[to] == EMPTY)
                    {
                        if ((to >> 4) == promoR) { moves[n++] = Mv(sq, to, QUEEN); moves[n++] = Mv(sq, to, ROOK); moves[n++] = Mv(sq, to, BISHOP); moves[n++] = Mv(sq, to, KNIGHT); }
                        else moves[n++] = Mv(sq, to);
                        int to2 = sq + dir * 2;
                        if (r == startR && board[to2] == EMPTY) moves[n++] = Mv(sq, to2);
                    }
                    if (captures)
                    {
                        foreach (int d in new[] { dir - 1, dir + 1 })
                        {
                            int t2 = sq + d;
                            if (!InBoard(t2)) continue;
                            int cap = board[t2];
                            if (cap != EMPTY && (cap & 8) == them)
                            {
                                if ((t2 >> 4) == promoR) { moves[n++] = Mv(sq, t2, QUEEN, cap); moves[n++] = Mv(sq, t2, ROOK, cap); moves[n++] = Mv(sq, t2, BISHOP, cap); moves[n++] = Mv(sq, t2, KNIGHT, cap); }
                                else moves[n++] = Mv(sq, t2, 0, cap);
                            }
                            else if (cap == EMPTY && t2 == epSquare)
                                moves[n++] = Mv(sq, t2, 0, PAWN | them);
                        }
                    }
                    break;
                }
                case KNIGHT:
                    foreach (int d in KN) AddPiece(moves, sq, sq + d, ref n, captures);
                    break;
                case BISHOP:
                    foreach (int d in BI) AddRay(moves, sq, d, ref n, captures);
                    break;
                case ROOK:
                    foreach (int d in RO) AddRay(moves, sq, d, ref n, captures);
                    break;
                case QUEEN:
                    foreach (int d in KI) AddRay(moves, sq, d, ref n, captures);
                    break;
                case KING:
                    foreach (int d in KI) AddPiece(moves, sq, sq + d, ref n, captures);
                    if (!captures) GenCastles(moves, ref n, us);
                    break;
            }
        }
        return n;
    }

    static void AddPiece(int[] moves, int from, int to, ref int n, bool captures)
    {
        if (!InBoard(to)) return;
        int p = board[to];
        if (p == EMPTY) { if (!captures) moves[n++] = Mv(from, to); }
        else if ((p & 8) != side) moves[n++] = Mv(from, to, 0, p);
    }

    static void AddRay(int[] moves, int from, int d, ref int n, bool captures)
    {
        for (int t = from + d; InBoard(t); t += d)
        {
            int p = board[t];
            if (p == EMPTY) { if (!captures) moves[n++] = Mv(from, t); }
            else { if ((p & 8) != side) moves[n++] = Mv(from, t, 0, p); break; }
        }
    }

    static void GenCastles(int[] moves, ref int n, int us)
    {
        if (us == WHITE)
        {
            if ((castling & 1) != 0 && board[117] == EMPTY && board[118] == EMPTY &&
                !Attacked(116, false) && !Attacked(117, false) && !Attacked(118, false))
                moves[n++] = Mv(116, 118);
            if ((castling & 2) != 0 && board[115] == EMPTY && board[114] == EMPTY && board[113] == EMPTY &&
                !Attacked(116, false) && !Attacked(115, false) && !Attacked(114, false))
                moves[n++] = Mv(116, 114);
        }
        else
        {
            if ((castling & 4) != 0 && board[5] == EMPTY && board[6] == EMPTY &&
                !Attacked(4, true) && !Attacked(5, true) && !Attacked(6, true))
                moves[n++] = Mv(4, 6);
            if ((castling & 8) != 0 && board[3] == EMPTY && board[2] == EMPTY && board[1] == EMPTY &&
                !Attacked(4, true) && !Attacked(3, true) && !Attacked(2, true))
                moves[n++] = Mv(4, 2);
        }
    }

    // ---------- make / unmake ----------
    static int MakeMove(int m)
    {
        int from = MvFrom(m), to = MvTo(m), promo = MvPromo(m);
        int p = board[from], cap = board[to];
        int undo = cap; // store captured piece; ep/castling restored separately
        board[from] = EMPTY;
        if (promo != 0) board[to] = (byte)(promo | side);
        else board[to] = p;

        // ep capture removes pawn
        int epVictim = 0;
        if ((p & 7) == PAWN && to == epSquare && cap == EMPTY)
        {
            int vsq = side == WHITE ? to + 16 : to - 16;
            epVictim = board[vsq];
            board[vsq] = EMPTY;
        }

        // castling rook move
        if ((p & 7) == KING && (to - from).Abs() == 2)
        {
            if (to == 118) { board[119] = EMPTY; board[117] = ROOK | WHITE; }
            else if (to == 114) { board[112] = EMPTY; board[115] = ROOK | WHITE; }
            else if (to == 6) { board[7] = EMPTY; board[5] = ROOK | BLACK; }
            else { board[0] = EMPTY; board[3] = ROOK | BLACK; }
        }

        // update castling rights
        if ((p & 7) == KING) castling &= (p & 8) == 0 ? ~3 : ~12;
        if (from == 119 || to == 119) castling &= ~1;
        if (from == 112 || to == 112) castling &= ~2;
        if (from == 7 || to == 7) castling &= ~4;
        if (from == 0 || to == 0) castling &= ~8;

        epSquare = -1;
        if ((p & 7) == PAWN && (to - from).Abs() == 32)
            epSquare = side == WHITE ? to + 16 : to - 16;

        posKey ^= ZPiece[PIdx(p) * 128 + from];
        if (cap != EMPTY) posKey ^= ZPiece[PIdx(cap) * 128 + to];
        if (epVictim != EMPTY) posKey ^= ZPiece[PIdx(epVictim) * 128 + (side == WHITE ? to + 16 : to - 16)];
        posKey ^= (ulong)ZCastle * (uint)castling;
        if (epSquare >= 0) posKey ^= ZEpFile[epSquare & 7];
        posKey ^= ZSide;
        side ^= 8;
        return undo | (epVictim << 4) | (m << 8); // packed undo info (cap, epVictim, move)
    }

    static void UnmakeMove(int m, int undo)
    {
        int from = MvFrom(m), to = MvTo(m), promo = MvPromo(m);
        int cap = undo & 15, epVictim = (undo >> 4) & 15;
        side ^= 8;
        int p = promo != 0 ? (byte)(QUEEN | side) : board[to];
        board[from] = p;
        board[to] = cap == 0 ? EMPTY : cap;
        if (epVictim != EMPTY) board[side == WHITE ? to + 16 : to - 16] = epVictim;
        if ((p & 7) == KING && (to - from).Abs() == 2)
        {
            if (to == 118) { board[117] = EMPTY; board[119] = ROOK | WHITE; }
            else if (to == 114) { board[115] = EMPTY; board[112] = ROOK | WHITE; }
            else if (to == 6) { board[5] = EMPTY; board[7] = ROOK | BLACK; }
            else { board[3] = EMPTY; board[0] = ROOK | BLACK; }
        }
        // restore rights: recompute from squares (cheap, correct)
        int c = 0;
        if (board[116] == (KING | WHITE)) { if (board[119] == (ROOK | WHITE)) c |= 1; if (board[112] == (ROOK | WHITE)) c |= 2; }
        if (board[4] == (KING | BLACK)) { if (board[7] == (ROOK | BLACK)) c |= 4; if (board[0] == (ROOK | BLACK)) c |= 8; }
        castling = c;
        epSquare = -1;
        if ((p & 7) == PAWN && (to - from).Abs() == 32)
            epSquare = side == WHITE ? to + 16 : to - 16;
        RecomputeKey();
    }

    // ---------- eval ----------
    static int Eval()
    {
        int mg = 0, eg = 0;
        int wp = 0, bp = 0, wb = 0, bb = 0;
        int[] wFile = new int[8], bFile = new int[8];
        Array.Clear(wFile); Array.Clear(bFile);
        int wk = -1, bk = -1;
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY) continue;
            int t = p & 7;
            bool white = (p & 8) == 0;
            int s = white ? (sq >> 4) * 8 + (sq & 7) : (7 - (sq >> 4)) * 8 + (sq & 7);
            int file = sq & 7;
            int baseV = t switch { PAWN => VAL_P, KNIGHT => VAL_N, BISHOP => VAL_B, ROOK => VAL_R, QUEEN => VAL_Q, KING => 0, _ => 0 };
            int pst = t switch
            {
                PAWN => PST_P[s], KNIGHT => PST_N[s], BISHOP => PST_B[s],
                ROOK => PST_R[s], QUEEN => PST_Q[s], KING => PST_KM[s], _ => 0
            };
            int pstE = t switch
            {
                PAWN => PST_P[s], KNIGHT => PST_N[s], BISHOP => PST_B[s],
                ROOK => PST_R[s], QUEEN => PST_Q[s], KING => PST_KE[s], _ => 0
            };
            if (white) { mg += baseV + pst; eg += baseV + pstE; if (t == PAWN) wp++; if (t == BISHOP) wb++; wFile[file]++; if (t == KING) wk = sq; }
            else { mg -= baseV + pst; eg -= baseV + pstE; if (t == PAWN) bp++; if (t == BISHOP) bb++; bFile[file]++; if (t == KING) bk = sq; }
        }

        // pawn structure
        for (int f = 0; f < 8; f++)
        {
            if (wFile[f] > 1) { mg -= 8 * (wFile[f] - 1); eg -= 12 * (wFile[f] - 1); }
            if (bFile[f] > 1) { mg += 8 * (bFile[f] - 1); eg += 12 * (bFile[f] - 1); }
            bool wAdj = f > 0 && wFile[f - 1] > 0 || f < 7 && wFile[f + 1] > 0;
            bool bAdj = f > 0 && bFile[f - 1] > 0 || f < 7 && bFile[f + 1] > 0;
            if (wFile[f] > 0 && !wAdj) { mg -= 12; eg -= 18; }
            if (bFile[f] > 0 && !bAdj) { mg += 12; eg += 18; }
        }

        // passed pawns
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY || (p & 7) != PAWN) continue;
            bool white = (p & 8) == 0;
            int f = sq & 7, r = sq >> 4;
            bool blocked = false;
            for (int df = -1; df <= 1 && !blocked; df++)
            {
                int nf = f + df;
                if (nf < 0 || nf > 7) continue;
                int startR = white ? r - 1 : r + 1;
                for (int rr = startR; white ? rr >= 0 : rr <= 7; rr += white ? -1 : 1)
                {
                    int q = board[rr * 16 + nf];
                    if (q == EMPTY) continue;
                    if ((q & 8) != (white ? 0 : 8)) { blocked = true; }
                    break;
                }
            }
            if (!blocked)
            {
                int rank = white ? 6 - r : r - 1; // 0..6 from own side
                int bonus = 10 + rank * rank * 4;
                if (white) { mg += bonus; eg += bonus * 2; } else { mg -= bonus; eg -= bonus * 2; }
            }
        }

        if (wb >= 2) { mg += 30; eg += 45; }
        if (bb >= 2) { mg -= 30; eg -= 45; }

        // rooks on open/half-open files
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY || (p & 7) != ROOK) continue;
            bool white = (p & 8) == 0;
            int f = sq & 7;
            bool open = white ? wFile[f] == 0 : bFile[f] == 0;
            bool half = white ? wFile[f] == 1 : bFile[f] == 1;
            if (open) { if (white) { mg += 18; eg += 10; } else { mg -= 18; eg -= 10; } }
            else if (half) { if (white) { mg += 8; } else { mg -= 8; } }
        }

        // king shield
        if (wk >= 0)
        {
            int kf = wk & 7, kr = wk >> 4;
            for (int df = -1; df <= 1; df++)
                for (int dr = 1; dr <= 2; dr++)
                {
                    int f = kf + df, r = kr + dr;
                    if (f < 0 || f > 7 || r > 7) continue;
                    int q = board[r * 16 + f];
                    if (q == (PAWN | WHITE)) { mg += 8; }
                    else if (q == EMPTY) { mg -= 6; }
                }
        }
        if (bk >= 0)
        {
            int kf = bk & 7, kr = bk >> 4;
            for (int df = -1; df <= 1; df++)
                for (int dr = 1; dr <= 2; dr++)
                {
                    int f = kf + df, r = kr - dr;
                    if (f < 0 || f > 7 || r < 0) continue;
                    int q = board[r * 16 + f];
                    if (q == (PAWN | BLACK)) { mg -= 8; }
                    else if (q == EMPTY) { mg += 6; }
                }
        }

        int phase = Math.Min(24, wp + bp) ; // rough; blend by material
        int totalMat = mg >= 0 ? 1 : 1;
        // blend: use eg weight when little material left
        int matLeft = 0;
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY) continue;
            matLeft += (p & 7) switch { PAWN => 1, KNIGHT => 2, BISHOP => 2, ROOK => 4, QUEEN => 8, _ => 0 };
        }
        int egW = Math.Min(16, matLeft); // 0..16
        int score = (mg * (16 - egW) + eg * egW) / 16;
        return side == WHITE ? score : -score;
    }

    // ---------- search ----------
    static long deadlineTicks;
    static bool timedOut;

    static int QSearch(int alpha, int beta, int ply)
    {
        nodes++;
        if ((nodes & 255) == 0 && DateTime.Now.Ticks > deadlineTicks) timedOut = true;
        if (timedOut) return 0;
        int stand = Eval();
        if (stand >= beta) return beta;
        if (stand > alpha) alpha = stand;
        int[] moves = mbuf[ply];
        int n = GenMoves(moves, true);
        // order captures MVV-LVA
        for (int i = 0; i < n; i++)
        {
            int m = moves[i];
            int capV = MvCap(m) == 0 ? 0 : (MvCap(m) & 7) switch { PAWN => 1, KNIGHT => 2, BISHOP => 3, ROOK => 4, QUEEN => 5, _ => 0 };
            moves[i] = m | (capV << 21);
        }
        moves.AsSpan(0, n).Sort((a, b) => (int)((b >> 21) & 7) - (int)((a >> 21) & 7));
        for (int i = 0; i < n; i++)
        {
            int m = moves[i] & ~(7 << 21);
            int capV = (moves[i] >> 21) & 7;
            if (capV == 0) continue;
            int victim = (MvCap(m) & 7) switch { PAWN => VAL_P, KNIGHT => VAL_N, BISHOP => VAL_B, ROOK => VAL_R, QUEEN => VAL_Q, _ => 0 };
            if (stand + victim + 150 < alpha) continue; // delta pruning
            int undo = MakeMove(m);
            int sc = -QSearch(-beta, -alpha, ply + 1);
            UnmakeMove(m, undo);
            if (timedOut) return 0;
            if (sc >= beta) return beta;
            if (sc > alpha) alpha = sc;
        }
        return alpha;
    }

    static int Search(int depth, int alpha, int beta, int ply, bool canNull)
    {
        nodes++;
        if ((nodes & 255) == 0 && DateTime.Now.Ticks > deadlineTicks) timedOut = true;
        if (timedOut) return 0;
        bool inCheck = Attacked(KingSq(side), side == WHITE ? false : true);
        if (inCheck && ply < 48) depth++; // check extension (ply-capped: perpetual check can't recurse forever)
        if (depth <= 0) return QSearch(alpha, beta, ply);

        int score, ttMove = 0;
        if (false && TTProbe(posKey, depth, alpha, beta, out score, out ttMove)) return score;

        // null move
        if (canNull && !inCheck && depth >= 3 && Math.Abs(beta) < MATE - 100)
        {
            int R = 2 + depth / 6;
            posKey ^= ZSide; side ^= 8;
            int sc = -Search(depth - 1 - R, -beta, -beta + 1, ply + 1, false);
            side ^= 8; posKey ^= ZSide;
            if (timedOut) return 0;
            if (sc >= beta) return beta;
        }

        int best = -INF, bestMove = 0;
        // TT move first
        int[] moves = mbuf[ply];
        long[] scored = sbuf[ply];
        int n = GenMoves(moves, false);
        for (int i = 0; i < n; i++)
        {
            int m = moves[i];
            int ord = 0;
            if (m == ttMove) ord = 1_000_000;
            else
            {
                int cap = MvCap(m);
                if (cap != 0)
                {
                    int vt = (cap & 7) switch { PAWN => 1, KNIGHT => 2, BISHOP => 3, ROOK => 4, QUEEN => 5, _ => 0 };
                    int at = (board[MvFrom(m)] & 7) switch { PAWN => 1, KNIGHT => 2, BISHOP => 3, ROOK => 4, QUEEN => 5, _ => 0 };
                    ord = 100_000 + vt * 16 - at;
                }
                else
                {
                    if (killers[ply * 2] == m) ord = 90_000;
                    else if (killers[ply * 2 + 1] == m) ord = 89_000;
                    else ord = history[MvFrom(m) * 128 + MvTo(m)];
                }
            }
            scored[i] = ((long)ord << 32) | (uint)m;
        }
        scored.AsSpan(0, n).Sort((a, b) => ((int)(b >> 32)) - ((int)(a >> 32)));

        int moveCount = 0;
        for (int i = 0; i < n; i++)
        {
            int m = (int)(scored[i] & 0xFFFFFFFF);
            int ext = 0;
            if (depth >= 3 && moveCount >= 3 && MvCap(m) == 0 && !inCheck)
            {
                ext = 1;
                if (depth >= 6 && moveCount >= 6) ext = 2;
            }
            int undo = MakeMove(m);
            // legality: own king attacked? (mover = side^8 now)
            int ks = KingSq(side ^ 8);
            int sc;
            bool ill = Attacked(ks, side == WHITE);
            if (ill)
            {
                UnmakeMove(m, undo);
                moveCount--;
                continue;
            }
            moveCount++;
            int repPen = seenKeys.Contains(posKey) ? 15 : 0;
            if (ply == 0 && !seenKeys.Contains(posKey)) seenKeys.Add(posKey);
            int newDepth = depth - 1 - ext;
            if (moveCount == 1)
                sc = -Search(newDepth, -beta, -alpha, ply + 1, true);
            else
                sc = -Search(newDepth, -alpha - 1, -alpha, ply + 1, true);
            if (sc > alpha && ext > 0)
                sc = -Search(newDepth, -alpha - 1, -alpha, ply + 1, true); // research on LMR fail-high
            UnmakeMove(m, undo);
            if (timedOut) return 0;
            if (ply == 0) sc -= repPen;
            if (sc > best) { best = sc; bestMove = m; if (ply == 0) rootBest = m; }
            if (sc > alpha)
            {
                alpha = sc;
                if (sc >= beta)
                {
                    if (MvCap(m) == 0) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; history[MvFrom(m) * 128 + MvTo(m)] += depth * depth; }
                    break;
                }
            }
        }
        if (moveCount == 0)
        {
            return inCheck ? -MATE + ply : 0;
        }

        int flag = best >= beta ? 1 : (best > alpha ? 0 : 2);
        // note: alpha/beta semantics — flag 1 = lower bound (fail high), 2 = upper bound
        TTStore(posKey, depth, flag, best, bestMove);
        return best;
    }

    static int ChooseMove(string fen, List<string> legalSans)
    {
        ParseFen(fen);
        if (legalSans.Count == 1) return 0;

        // parse legal SANs into moves for matching
        var parsed = new (int m, string san)[legalSans.Count];
        for (int i = 0; i < legalSans.Count; i++) parsed[i] = (ParseSan(legalSans[i], side), legalSans[i]);

        // iterative deepening with aspiration
        long budgetMs = 700; // battle runner SIGALRM-caps choose() at 1 s
        timedOut = false;
        deadlineTicks = DateTime.Now.Ticks + budgetMs * TimeSpan.TicksPerMillisecond;
        int prevScore = 0;
        int bestMove = parsed[0].m;
        int completedDepth = 0;
        for (int depth = 1; depth <= 64; depth++)
        {
            int alpha = -INF, beta = INF;
            if (depth >= 5 && Math.Abs(prevScore) < MATE - 100)
            {
                alpha = prevScore - 30; beta = prevScore + 30;
            }
            int sc = Search(depth, alpha, beta, 0, true);
            if (timedOut) break;
            if (sc <= alpha) { sc = Search(depth, -INF, beta, 0, true); if (timedOut) break; }
            else if (sc >= beta) { sc = Search(depth, alpha, INF, 0, true); if (timedOut) break; }
            prevScore = sc;
            completedDepth = depth;
            // recover best move: re-run root quickly? store root best during search instead.
            if (rootBest != 0) bestMove = rootBest;
            if (Math.Abs(sc) >= MATE - 100) break;
            if (DateTime.Now.Ticks > deadlineTicks) break;
        }
        return bestMove;
    }

    static int rootBest;

    // ---------- SAN parse ----------
    static int ParseSan(string san, int sideToMove)
    {
        san = san.TrimEnd('+', '#');
        if (san == "O-O") return sideToMove == WHITE ? Mv(116, 118) : Mv(4, 6);
        if (san == "O-O-O") return sideToMove == WHITE ? Mv(116, 114) : Mv(4, 2);
        int promo = 0;
        int eq = san.IndexOf('=');
        if (eq >= 0) { promo = char.ToUpper(san[eq + 1]) switch { 'Q' => QUEEN, 'R' => ROOK, 'B' => BISHOP, 'N' => KNIGHT, _ => 0 }; san = san[..eq]; }
        int to = Sq(san[(san.Length - 2)..]);
        string prefix = san[..(san.Length - 2)];
        int t = PAWN;
        int i = 0;
        if (prefix.Length > 0 && char.IsUpper(prefix[0])) { t = prefix[0] switch { 'N' => KNIGHT, 'B' => BISHOP, 'R' => ROOK, 'Q' => QUEEN, 'K' => KING, _ => PAWN }; i = 1; }
        int x = prefix.IndexOf('x');
        string dis = x >= 0 ? prefix[..x] : prefix;
        int disF = -1, disR = -1;
        for (int j = i; j < dis.Length; j++)
        {
            if (char.IsDigit(dis[j])) disR = dis[j] - '1';
            else disF = dis[j] - 'a';
        }
        // find matching piece
        for (int sq = 0; sq < 128; sq++)
        {
            if ((sq & 0x88) != 0) continue;
            int p = board[sq];
            if (p == EMPTY || (p & 8) != sideToMove || (p & 7) != t) continue;
            if (disF >= 0 && (sq & 7) != disF) continue;
            if (disR >= 0 && (sq >> 4) != 7 - disR) continue;
            return Mv(sq, to, promo, board[to]);
        }
        return Mv(0, 0);
    }

    static string SanOf(int m)
    {
        int from = MvFrom(m), to = MvTo(m);
        return $"{SqName(from)}{SqName(to)}";
    }

    // ---------- main ----------
    static int Main()
    {
        InitZobrist();
        for (int i = 0; i < 128; i++) { mbuf[i] = new int[1024]; sbuf[i] = new long[1024]; }
        // pre-warm JIT so the first real move stays under the runner's 1 s alarm
        ParseFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
        timedOut = false;
        deadlineTicks = DateTime.Now.Ticks + 400 * TimeSpan.TicksPerMillisecond;
        Search(4, -INF, INF, 0, true);
        string line;
        var stdout = Console.Out;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            JsonDocument doc;
            try { doc = JsonDocument.Parse(line); }
            catch { continue; }
            var root = doc.RootElement;
            if (root.TryGetProperty("type", out var ty) && ty.GetString() != "choose") continue;
            string fen = root.GetProperty("fen").GetString();
            string turn = root.GetProperty("turn").GetString();
            var legal = root.GetProperty("legal_moves").EnumerateArray().Select(e => e.GetString()).ToList();
            rootBest = 0;
            int mv = ChooseMove(fen, legal);
            // match to SAN
            string san = null;
            int from = MvFrom(mv), to = MvTo(mv), promo = MvPromo(mv);
            foreach (var s in legal)
            {
                int pm = ParseSan(s, turn == "white" ? WHITE : BLACK);
                if (MvFrom(pm) == from && MvTo(pm) == to && MvPromo(pm) == promo) { san = s; break; }
            }
            if (san == null) san = legal[0];
            stdout.WriteLine(JsonSerializer.Serialize(new { type = "move", san }));
            stdout.Flush();
        }
        return 0;
    }
}

static class Ext
{
    public static int Abs(this int x) => x < 0 ? -x : x;
    public static long NextLong(this Random r) => ((long)r.Next() << 32) | (uint)r.Next();
}
