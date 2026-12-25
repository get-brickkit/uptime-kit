#!/bin/sh
set -eu

SOURCE=${WAKEBIRD_URL:-https://wakebird.dev}
# Wakebird was called Uptime Kit until 0.1.4: an install from then stays in its folder.
DEFAULT_DIR=$HOME/wakebird
if [ -f "$HOME/uptime-kit/.env" ] && [ ! -d "$DEFAULT_DIR" ]; then DEFAULT_DIR=$HOME/uptime-kit; fi
DIR=${WAKEBIRD_DIR:-${UPTIME_KIT_DIR:-$DEFAULT_DIR}}
mkdir -p "$DIR"
cd "$DIR"
ENV_FILE=.env
# The folder, quoted for the commands this script prints.
folder="'$(printf %s "$PWD" | sed "s/'/'\\\\''/g")'"
# Variables for a second run go before sh: in front of curl the script never sees them.
again="curl -fsSL $SOURCE/install.sh | "
[ "$SOURCE" = https://wakebird.dev ] || again="${again}WAKEBIRD_URL='$SOURCE' "
[ "$DIR" = "$DEFAULT_DIR" ] || again="${again}WAKEBIRD_DIR=$folder "

# Two runs at once would write over each other's .env.
LOCK=.install.lock
if ! mkdir -m 700 "$LOCK" 2>/dev/null; then
    [ -d "$LOCK" ] || { echo "Cannot write in $DIR." >&2; exit 1; }
    echo "Another install is running in $DIR, or an earlier one was cut off." >&2
    echo "If none is running, remove its lock with this, and run the install command again:" >&2
    echo "  cd $folder && rm -r $LOCK" >&2
    exit 1
fi
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Left behind only when an earlier run could not finish writing .env, which may have lost its secrets.
if [ -e "$ENV_FILE.new" ]; then
    echo "An earlier run stopped while it saved your settings. All of them are in $DIR/$ENV_FILE.new." >&2
    echo "Check that the disk is not full, put them back with this, and run the install command again:" >&2
    echo "  cd $folder && cat $ENV_FILE.new > $ENV_FILE && rm $ENV_FILE.new" >&2
    exit 1
fi

# Everything is read from one copy: somebody may change .env during the questions.
OLD=$LOCK/old
if [ -e "$ENV_FILE" ]; then cat "$ENV_FILE" >"$OLD"; else : >"$OLD"; fi
# Compose skips the mark that some Windows editors put in front of the first line.
COPY=$LOCK/env
LC_ALL=C sed "1s/^$(printf '\357\273\277')//" "$OLD" >"$COPY"

# One row for each line of .env: its number, and the name it sets, "-" for none, or "+" when it goes on with the quoted
# value of a line above. Compose reads names and quotes in the same way.
env_lines() {
    LC_ALL=C awk '
        function fail(what) {
            print "In .env, the value of " name " on line " line " " what > "/dev/stderr"
            failed = 1
            exit 1
        }
        function closes(text, i, c) {
            for (i = 1; i <= length(text); i++) {
                c = substr(text, i, 1)
                if (c == "\\") i++
                else if (c == quote) {
                    # Compose reads what follows as the next setting.
                    if (substr(text, i + 1) !~ /^[ \t\r]*(#|$)/) fail("has more behind its closing quote. Put that on a line of its own.")
                    return 1
                }
            }
            return 0
        }
        quote != "" { print NR, "+"; if (closes($0)) quote = ""; next }
        !match($0, /^[ \t]*(export[ \t]+)?[^ \t=:#]+[ \t]*[=:][ \t]*/) { print NR, "-"; next }
        {
            value = substr($0, RLENGTH + 1)
            name = $0
            sub(/^[ \t]*(export[ \t]+)?/, "", name)
            sub(/[ \t]*[=:].*/, "", name)
            print NR, name
            line = NR
            quote = substr(value, 1, 1)
            if ((quote != "\"" && quote != "\047") || closes(substr(value, 2))) quote = ""
        }
        END {
            if (failed) exit 1
            if (quote != "") fail("has no closing quote.")
        }' "$COPY"
}
lines=$(env_lines) || exit 1

KEYS="WAKEBIRD_VERSION UPTIME_KIT_VERSION BASE_URL PORT ADMIN_EMAIL ADMIN_PASSWORD ADMIN_ORG_NAME SMTP_URL MAIL_FROM \
    UPTIME_ALLOW_PRIVATE_TARGETS WAKEBIRD_OFFLINE_AFTER_SEC AUTH_SECRET POSTGRES_PASSWORD BACKUP_S3_BUCKET \
    BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_ENDPOINT BACKUP_S3_REGION BACKUP_ENCRYPTION_KEY \
    BACKUP_KEEP_DAILY BACKUP_KEEP_MONTHLY \
    OIDC_ISSUER OIDC_CLIENT_ID OIDC_CLIENT_SECRET OIDC_NAME OIDC_SCOPES OIDC_TRUST_EMAIL \
    GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET \
    SSO_ALLOWED_DOMAINS SSO_DEFAULT_ROLE PASSWORD_SIGN_IN"
for key in $KEYS; do
    eval "env_value=\${$key:-}"
    # The last line that sets a name counts.
    at=$(printf '%s\n' "$lines" | sed -n "s/^\([0-9]*\) $key\$/\1/p" | tail -n 1)
    eval "at_$key=\$at"
    unset "saved_$key"
    if [ -z "$env_value" ] && [ -n "$at" ]; then
        env_line=$(sed -nE "${at}s/^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*[=:][[:space:]]*//p" "$COPY")
        if printf '%s\n' "$env_line" | grep -q "^['\"]" &&
            ! printf '%s\n' "$env_line" | grep -qE "^('(\\\\'|[^'])*'|\"([^\"\\]|\\\\.)*\")"; then
            echo "Write the value of $key in $DIR/$ENV_FILE on one line: its closing quote is missing there." >&2
            exit 1
        fi
        # Compose fills in a $ outside single quotes. The file written below has only single quotes.
        case $env_line in
            "'"*) ;;
            '"'*) env_line=$(printf '%s\n' "$env_line" | sed -E 's/^("([^"\\]|\\.)*").*/\1/') ;;
            *) env_line=${env_line%%[[:space:]]#*} ;;
        esac
        case $env_line in
            "'"*) ;;
            *'$'*) echo "Put the value of $key in $DIR/$ENV_FILE in single quotes: it has a \$ in it." >&2; exit 1 ;;
        esac
        # A line added by hand may have double quotes, or none and a comment, which Compose leaves out.
        env_value=$(printf '%s\n' "$env_line" |
            sed -E -e "s/^'((\\\\'|[^'])*)'.*/\1/" -e t -e 's/^"(([^"\\]|\\.)*)".*/\1/' -e 't unescape' \
                -e 's/[[:space:]]+(#.*)?$//' -e b -e ':unescape' -e 's/\\(["\\])/\1/g')
        eval "saved_$key=\$env_value"
    fi
    case $env_value in *"'"* | *\\) echo "Leave out the ' character and a \\ at the end in $key." >&2; exit 1 ;; esac
    eval "$key=\$env_value"
done

if [ -n "$UPTIME_KIT_VERSION" ] && [ -z "$WAKEBIRD_VERSION" ]; then
    echo "This install is pinned to Uptime Kit $UPTIME_KIT_VERSION. Its new name, Wakebird, starts at 0.1.4." >&2
    echo "To upgrade, run this, with latest or a version:" >&2
    echo "  ${again}WAKEBIRD_VERSION=latest sh" >&2
    exit 1
fi

# Its successor is chosen, so the old pin must not stop the next run.
UPTIME_KIT_VERSION=

# Piped into sh, stdin is the script itself: the questions are read from the terminal.
interactive=false
if (: </dev/tty) 2>/dev/null; then interactive=true; fi

ask() {
    current=$(eval "printf %s \"\${$1:-}\"")
    [ -n "$current" ] || current=$3
    if $interactive; then
        printf '%s [%s]: ' "$2" "$current"
        read -r answer </dev/tty
        [ -n "$answer" ] && current=$answer
    fi
    case $current in
        *"'"* | *\\) echo "Leave out the ' character and a \\ at the end." >&2; exit 1 ;;
    esac
    eval "$1=\$current"
}

secret() {
    if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32
    else od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    fi
}

docker compose version >/dev/null 2>&1 || { echo "Docker with Compose is needed: https://docs.docker.com/get-docker/" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is needed." >&2; exit 1; }

echo "Installing Wakebird in $DIR. Press Enter to keep the value in brackets."
ask PORT "Port on this machine" 8080
# PORT may name the address to listen on too, such as 192.168.1.5:8080.
case $PORT in
    127.0.0.1:* | 0.0.0.0:*) app=http://localhost:${PORT##*:} ;;
    *:*) app=http://$PORT ;;
    *) app=http://localhost:$PORT ;;
esac
ask BASE_URL "Address you will open it at" "$app"
case $BASE_URL in
    http://* | https://*) ;;
    *) echo "The address starts with http:// or https://" >&2; exit 1 ;;
esac
# The first account is made in the browser. A script can set ADMIN_EMAIL and ADMIN_PASSWORD instead.
if [ -n "$ADMIN_EMAIL" ] && [ -z "$ADMIN_PASSWORD" ]; then
    ADMIN_PASSWORD=$(secret | cut -c1-20)
    made_password=$ADMIN_PASSWORD
fi
if [ -n "$ADMIN_PASSWORD" ] && [ ${#ADMIN_PASSWORD} -lt 8 ]; then
    echo "The password needs 8 or more characters." >&2
    exit 1
fi

ask SMTP_URL "Mail server, like smtps://user:pass@smtp.example.com:465 (Enter to skip, or set it in the app)" ""
host=${BASE_URL#*://}
[ -z "$SMTP_URL" ] || ask MAIL_FROM "Send mail from" "Wakebird <alerts@${host%%[:/]*}>"
private=no
# Only 1 turns it on in the app: a 0 or a no written by hand stays off.
[ "$UPTIME_ALLOW_PRIVATE_TARGETS" != 1 ] || private=yes
ask private "Monitor addresses on your own network, like 192.168.x.x? yes or no" "$private"
case $private in y | Y | yes | 1) UPTIME_ALLOW_PRIVATE_TARGETS=1 ;; *) UPTIME_ALLOW_PRIVATE_TARGETS= ;; esac

ask BACKUP_S3_BUCKET "Back up every 6 hours to an S3 or R2 bucket? Its name (Enter to skip)" ""
if [ -n "$BACKUP_S3_BUCKET" ]; then
    ask BACKUP_S3_ENDPOINT "Its endpoint, like https://<account>.r2.cloudflarestorage.com (Enter for AWS)" ""
    ask BACKUP_S3_ACCESS_KEY_ID "Access key ID" ""
    ask BACKUP_S3_SECRET_ACCESS_KEY "Secret access key" ""
    [ -n "$BACKUP_ENCRYPTION_KEY" ] || BACKUP_ENCRYPTION_KEY=$(secret)
fi

[ -n "$AUTH_SECRET" ] || AUTH_SECRET=$(secret)
if [ -z "$POSTGRES_PASSWORD" ] && docker volume ls -q | grep -qx 'uptime-kit_uptime-kit-data'; then
    POSTGRES_PASSWORD=uptime
fi
[ -n "$POSTGRES_PASSWORD" ] || POSTGRES_PASSWORD=$(secret)

setting() { eval "printf \"%s='%s'\\n\" \"\$1\" \"\$$1\""; }

changed=' '
added=
for key in $KEYS; do
    eval "value=\$$key at=\$at_$key same=\${saved_$key+\"x\$saved_$key\"}"
    [ "x$value" != "$same" ] || continue
    if [ -n "$at" ]; then
        # The environment may repeat what the line says already.
        [ "$(sed -n "${at}p" "$COPY")" = "$key='$value'" ] || changed="$changed$at "
    elif [ -n "$value" ]; then added="$added $key"
    fi
done

# The file as it was, except for the lines of settings that have another value now.
changed_env() {
    replaced=
    while read -r number key; do
        # Without a line break at the end of the file, read fails on the last line, but has read it.
        IFS= read -r line <&3 || :
        if [ "$key" = + ] && [ -n "$replaced" ]; then continue; fi
        replaced=
        case $changed in
            *" $number "*) replaced=1; setting "$key" ;;
            *) printf '%s\n' "$line" ;;
        esac
    done 3<"$COPY" <<EOF
$lines
EOF
    for key in $added; do setting "$key"; done
}

new_env() {
    cat <<EOF
# Written by install.sh. Keep it private: it holds the secrets below.
# Values are in single quotes so Compose reads a $ as a $.
# Changing AUTH_SECRET signs everyone out; changing POSTGRES_PASSWORD locks out the existing database.
BASE_URL='$BASE_URL'
PORT='$PORT'
AUTH_SECRET='$AUTH_SECRET'
POSTGRES_PASSWORD='$POSTGRES_PASSWORD'
# Used once, when there is no account yet.
ADMIN_EMAIL='$ADMIN_EMAIL'
ADMIN_PASSWORD='$ADMIN_PASSWORD'
ADMIN_ORG_NAME='$ADMIN_ORG_NAME'
SMTP_URL='$SMTP_URL'
MAIL_FROM='$MAIL_FROM'
UPTIME_ALLOW_PRIVATE_TARGETS='$UPTIME_ALLOW_PRIVATE_TARGETS'
# Single sign-on, optional: https://wakebird.dev/docs/sign-in
OIDC_ISSUER='$OIDC_ISSUER'
OIDC_CLIENT_ID='$OIDC_CLIENT_ID'
OIDC_CLIENT_SECRET='$OIDC_CLIENT_SECRET'
OIDC_NAME='$OIDC_NAME'
OIDC_SCOPES='$OIDC_SCOPES'
OIDC_TRUST_EMAIL='$OIDC_TRUST_EMAIL'
GOOGLE_CLIENT_ID='$GOOGLE_CLIENT_ID'
GOOGLE_CLIENT_SECRET='$GOOGLE_CLIENT_SECRET'
GITHUB_CLIENT_ID='$GITHUB_CLIENT_ID'
GITHUB_CLIENT_SECRET='$GITHUB_CLIENT_SECRET'
SSO_ALLOWED_DOMAINS='$SSO_ALLOWED_DOMAINS'
SSO_DEFAULT_ROLE='$SSO_DEFAULT_ROLE'
PASSWORD_SIGN_IN='$PASSWORD_SIGN_IN'
# Seconds until a silent location counts as offline. Empty is 60.
WAKEBIRD_OFFLINE_AFTER_SEC='$WAKEBIRD_OFFLINE_AFTER_SEC'
# Backups. Without BACKUP_ENCRYPTION_KEY the backups cannot be decrypted: keep a copy of it elsewhere.
BACKUP_S3_BUCKET='$BACKUP_S3_BUCKET'
BACKUP_S3_ENDPOINT='$BACKUP_S3_ENDPOINT'
BACKUP_S3_REGION='$BACKUP_S3_REGION'
BACKUP_S3_ACCESS_KEY_ID='$BACKUP_S3_ACCESS_KEY_ID'
BACKUP_S3_SECRET_ACCESS_KEY='$BACKUP_S3_SECRET_ACCESS_KEY'
BACKUP_ENCRYPTION_KEY='$BACKUP_ENCRYPTION_KEY'
BACKUP_KEEP_DAILY='$BACKUP_KEEP_DAILY'
BACKUP_KEEP_MONTHLY='$BACKUP_KEEP_MONTHLY'
# The image version, like 0.1.0. Empty follows the latest release.
WAKEBIRD_VERSION='$WAKEBIRD_VERSION'
EOF
}

# With a dot at the end, so that a line break there counts too.
contents() { cat "$1" 2>/dev/null || :; echo .; }

umask 077
if [ -s "$COPY" ] && [ "$changed$added" = ' ' ]; then
    echo "Nothing to change in $DIR/$ENV_FILE."
else
    if [ "$(contents "$ENV_FILE")" != "$(contents "$OLD")" ]; then
        echo "$DIR/$ENV_FILE was changed while this ran, so nothing was saved. Run the install command again." >&2
        exit 1
    fi
    if [ -e "$ENV_FILE" ] && [ ! -w "$ENV_FILE" ]; then
        echo "Nothing was saved: $DIR/$ENV_FILE is read-only. Make it writable, and run the install command again." >&2
        exit 1
    fi
    if [ -s "$COPY" ]; then changed_env >"$LOCK/new"; else new_env >"$LOCK/new"; fi
    mv "$LOCK/new" "$ENV_FILE.new"
    # Written into the old file, which may be a link and has an owner. When this fails, .env.new still has it all.
    cat "$ENV_FILE.new" >"$ENV_FILE"
    rm -f "$ENV_FILE.new"
    echo "Saved $DIR/$ENV_FILE."
fi

curl -fsSL "$SOURCE/compose.yml" -o compose.yml.new
# Until 0.1.5 compose.yml did not pass these on, so a number in .env had no effect.
counts() {
    case $2 in '' | *[!0-9]*) return 0 ;; esac
    if [ "$2" -gt 0 ] && [ "$2" -lt "$3" ] && ! grep -q "$1" compose.yml; then
        echo "$1=$2 counts from now on: the next backup deletes older ones."
    fi
}
if [ -n "$BACKUP_S3_BUCKET" ] && [ -f compose.yml ]; then
    counts BACKUP_KEEP_DAILY "$BACKUP_KEEP_DAILY" 30
    counts BACKUP_KEEP_MONTHLY "$BACKUP_KEEP_MONTHLY" 12
fi
mv compose.yml.new compose.yml

start=y
if $interactive; then
    printf 'Start it now? [Y/n]: '
    read -r start </dev/tty
    [ -n "$start" ] || start=y
fi
case $start in
    y | Y | yes)
        # Not joined with &&: a pull that fails must stop the script.
        docker compose pull
        docker compose up -d ;;
    *)
        echo "Start it later with: cd $folder && docker compose up -d"
        if [ -n "$ADMIN_EMAIL" ]; then
            [ "$PASSWORD_SIGN_IN" != off ] || made_password=
            echo "Then sign in as $ADMIN_EMAIL${made_password:+ with the password $made_password}"
        else echo "The setup link is then in: docker compose logs app"
        fi
        exit 0 ;;
esac

echo
echo "Waiting for Wakebird to start..."
tries=0
# No proxy: the app is on this machine.
until curl --noproxy '*' -fsS "$app/_health" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 90 ]; then
        echo "It did not answer on port $PORT. See what happened: cd $folder && docker compose logs app" >&2
        exit 1
    fi
    sleep 1
done

# A container that was not restarted still logs its first setup link: ask the app whether it counts.
instance=$(curl --noproxy '*' -fsS --retry 3 "$app/api/uptime/instance" 2>/dev/null || true)
if [ "${instance#*'"setupNeeded":true'}" != "$instance" ]; then
    link=$(docker compose logs app 2>/dev/null | grep -o 'https\{0,1\}://[^ ]*/setup#[A-Za-z0-9_-]*' | tail -n 1)
    echo "Wakebird is running. Create your account at:"
    echo "${link:-the link in: cd $folder && docker compose logs app}"
else
    echo "Wakebird is running at $BASE_URL"
    if [ -n "$instance" ] && [ "${instance#*setupNeeded}" = "$instance" ] && [ -z "$ADMIN_EMAIL" ]; then
        echo "This version has no setup page. To make the first account, run this with your email:"
        echo "  ${again}ADMIN_EMAIL=you@example.com sh"
    fi
    if [ -n "${made_password:-}" ] && ! docker compose logs app 2>/dev/null | grep -q 'Created the first user'; then
        echo "There is an account already, so ADMIN_EMAIL was not used."
    elif [ -n "$ADMIN_EMAIL" ]; then
        [ "$PASSWORD_SIGN_IN" != off ] || made_password=
        echo "Sign in as $ADMIN_EMAIL${made_password:+ with the password $made_password}"
    fi
fi
echo "To upgrade, run the install command again."
