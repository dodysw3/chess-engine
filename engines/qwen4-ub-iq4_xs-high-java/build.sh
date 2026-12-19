#!/bin/sh
set -e
cd "$(dirname "$0")"
mkdir -p build
javac -d build src/Engine.java
jar cfe app.jar Engine -C build .
printf '#!/bin/sh\nexec java -Xmx768m -jar "$(dirname "$0")/app.jar" "$@"\n' > engine
chmod +x engine