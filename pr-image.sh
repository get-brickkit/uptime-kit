#!/bin/bash
# Usage: pr-image.sh <pr number> <image.png>...   Prints Markdown for each image.
set -eu
repo=get-brickkit/wakebird; pr=$1; shift
for f in "$@"; do
  name=$(basename "$f"); path="pr-$pr/$name"
  for try in 1 2 3 4 5; do
    sha=$(gh api "repos/$repo/contents/$path?ref=assets" -q .sha 2>/dev/null || true)
    case $sha in *[!0-9a-f]*) sha= ;; esac
    if FILE="$f" SHA="$sha" NAME="$path" python3 -c '
import base64,json,os
d={"message":"Image "+os.environ["NAME"],"branch":"assets","content":base64.b64encode(open(os.environ["FILE"],"rb").read()).decode()}
if os.environ["SHA"]: d["sha"]=os.environ["SHA"]
print(json.dumps(d))' | gh api -X PUT "repos/$repo/contents/$path" --input - >/dev/null 2>&1; then break; fi
    [ $try = 5 ] && { echo "could not upload $f" >&2; exit 1; }; sleep $((try * 2))
  done
  echo "![${name%.*}](https://github.com/$repo/blob/assets/$path?raw=true)"
done
