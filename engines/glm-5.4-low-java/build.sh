#!/bin/bash
# Rebuild glm-5.4-low-java: classes -> app.jar -> CDS archives. Run from anywhere.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
cd "$DIR"
JFLAGS="-XX:+UseSerialGC -Xms48m -Xmx256m -Xss1m -XX:CompressedClassSpaceSize=32m -XX:MaxMetaspaceSize=64m -XX:ReservedCodeCacheSize=32m -XX:-UsePerfData"
rm -rf classes app.jar app.jsa && mkdir classes
javac -g:none -d classes src/*.java
jar --create --file app.jar --main-class Engine -C classes .
[ -d runtime ] || jlink --add-modules java.base,jdk.management --strip-debug --no-header-files --no-man-pages --compress=zip-6 --output runtime
[ -f runtime/lib/server/classes.jsa ] || ./runtime/bin/java -Xshare:dump >/dev/null 2>&1
# app class-data-sharing archive: cuts JVM startup for the 1 s first-move timeout
echo '{"type":"choose","fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR white KQkq -","turn":"white","legal_moves":["e4","d4"],"ply":0,"error":null}' \
  | ./runtime/bin/java $JFLAGS -XX:ArchiveClassesAtExit=app.jsa -jar app.jar >/dev/null
chmod 444 app.jsa
rm -rf classes
echo "built: $(ls -la app.jar app.jsa | awk '{print $5, $9}' | tr '\n' ' ')"
