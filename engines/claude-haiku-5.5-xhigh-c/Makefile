CC ?= gcc
CFLAGS ?= -O2 -std=c11 -Wall -Wextra

engine: engine.c
	$(CC) $(CFLAGS) -static -o $@ engine.c -lm

clean:
	rm -f engine

.PHONY: clean
