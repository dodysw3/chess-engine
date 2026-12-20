#!/bin/sh
# The offline runner limits processes. Prefer a real Node binary over a mise shim,
# which may try to start its own multi-threaded runtime before launching Node.
remaining=$PATH
while [ -n "$remaining" ]; do
    dir=${remaining%%:*}
    case "$remaining" in
        *:*) remaining=${remaining#*:} ;;
        *) remaining= ;;
    esac
    case "$dir" in
        /*/mise/shims|''|.) continue ;;
    esac
    if [ -x "$dir/node" ]; then
        exec "$dir/node" --v8-pool-size=2 engine.ts
    fi
done
export TOKIO_WORKER_THREADS=1
exec node --v8-pool-size=2 engine.ts
