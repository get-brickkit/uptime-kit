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

for key in WAKEBIRD_VERSION UPTIME_KIT_VERSION BASE_URL PORT ADMIN_EMAIL ADMIN_PASSWORD ADMIN_ORG_NAME SMTP_URL MAIL_FROM \
    UPTIME_ALLOW_PRIVATE_TARGETS WAKEBIRD_OFFLINE_AFTER_SEC AUTH_SECRET POSTGRES_PASSWORD BACKUP_S3_BUCKET \
    BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_ENDPOINT BACKUP_ENCRYPTION_KEY; do
    eval "env_value=\${$key:-}"
    if [ -z "$env_value" ] && [ -f "$ENV_FILE" ]; then
        env_value=$(sed -n "s/^$key='\(.*\)'$/\1/p" "$ENV_FILE" | tail -n 1)
    fi
    eval "$key=\$env_value"
done

if [ -n "$UPTIME_KIT_VERSION" ] && [ -z "$WAKEBIRD_VERSION" ]; then
    echo "This install is pinned to Uptime Kit $UPTIME_KIT_VERSION. Its new name, Wakebird, starts at 0.1.4." >&2
    echo "To upgrade, run this again with WAKEBIRD_VERSION=latest, or with a version." >&2
    exit 1
fi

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
        *"'"*) echo "Leave out the ' character." >&2; exit 1 ;;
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
ask BASE_URL "Address you will open it at" "http://localhost:$PORT"
case $BASE_URL in
    http://* | https://*) ;;
    *) echo "The address starts with http:// or https://" >&2; exit 1 ;;
esac
ask ADMIN_EMAIL "Your email (the first account)" ""
[ -n "$ADMIN_EMAIL" ] || { echo "An email is needed for the first account." >&2; exit 1; }
ask ADMIN_ORG_NAME "Team name" "My team"

if [ -z "$ADMIN_PASSWORD" ] && $interactive; then
    printf 'Password, 8 or more characters (Enter makes one): '
    stty -echo </dev/tty 2>/dev/null || true
    read -r ADMIN_PASSWORD </dev/tty
    stty echo </dev/tty 2>/dev/null || true
    echo
fi
if [ -z "$ADMIN_PASSWORD" ]; then
    ADMIN_PASSWORD=$(secret | cut -c1-20)
    made_password=$ADMIN_PASSWORD
fi
case $ADMIN_PASSWORD in *"'"*) echo "Leave out the ' character." >&2; exit 1 ;; esac
[ ${#ADMIN_PASSWORD} -ge 8 ] || { echo "The password needs 8 or more characters." >&2; exit 1; }

ask SMTP_URL "Mail server, like smtps://user:pass@smtp.example.com:465 (Enter to skip, or set it in the app)" ""
host=${BASE_URL#*://}
[ -z "$SMTP_URL" ] || ask MAIL_FROM "Send mail from" "Wakebird <alerts@${host%%[:/]*}>"
private=no
[ -z "$UPTIME_ALLOW_PRIVATE_TARGETS" ] || private=yes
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

umask 077
cat >"$ENV_FILE" <<EOF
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
# Seconds until a silent location counts as offline. Empty is 60.
WAKEBIRD_OFFLINE_AFTER_SEC='$WAKEBIRD_OFFLINE_AFTER_SEC'
# Backups. Without BACKUP_ENCRYPTION_KEY the backups cannot be decrypted: keep a copy of it elsewhere.
BACKUP_S3_BUCKET='$BACKUP_S3_BUCKET'
BACKUP_S3_ENDPOINT='$BACKUP_S3_ENDPOINT'
BACKUP_S3_ACCESS_KEY_ID='$BACKUP_S3_ACCESS_KEY_ID'
BACKUP_S3_SECRET_ACCESS_KEY='$BACKUP_S3_SECRET_ACCESS_KEY'
BACKUP_ENCRYPTION_KEY='$BACKUP_ENCRYPTION_KEY'
# The image version, like 0.1.0. Empty follows the latest release.
WAKEBIRD_VERSION='$WAKEBIRD_VERSION'
EOF
echo "Saved $DIR/$ENV_FILE."

curl -fsSL "$SOURCE/compose.yml" -o compose.yml.new
mv compose.yml.new compose.yml

start=y
if $interactive; then
    printf 'Start it now? [Y/n]: '
    read -r start </dev/tty
    [ -n "$start" ] || start=y
fi
case $start in
    y | Y | yes) docker compose pull && docker compose up -d ;;
    *) echo "Start it later with: cd $DIR && docker compose up -d"; exit 0 ;;
esac

echo
echo "Wakebird is starting at $BASE_URL"
echo "Sign in as $ADMIN_EMAIL${made_password:+ with the password $made_password}"
echo "To upgrade, run the install command again."
