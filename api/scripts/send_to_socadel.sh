#!/bin/bash
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# 1. Authentification PostgreSQL automatique
export PGPASSFILE="/var/www/numericexport/.pgpass"

# 2. Configuration SFTP SOCADEL
SOCADEL_USER="socadel_sftp"
SOCADEL_HOST="192.167.0.15"
SOCADEL_PORT="22"
SSH_KEY="/home/apps-runner/.ssh/id_rsa"
REMOTE_DIR="/var/socadel/db_mysql"

LOCAL_CSV="/tmp/db_facture.csv"
LOG_FILE="/var/www/numericexport/api/logs/send_to_socadel.log"

mkdir -p "$(dirname "$LOG_FILE")"

echo "$(date) - Début de l'export de mysql_invoices_all..." >> "$LOG_FILE"

# 3. Exportation locale du CSV depuis PostgreSQL
psql -h localhost -p 5432 -U nextltd_user -d nextltd_db -c "\copy (SELECT * FROM mysql_invoices_all) TO '$LOCAL_CSV' WITH (FORMAT csv, HEADER true);" >> "$LOG_FILE" 2>&1

if [ $? -ne 0 ]; then
    echo "$(date) - ERREUR : Échec de l'exportation PostgreSQL." >> "$LOG_FILE"
    exit 1
fi

echo "$(date) - Exportation réussie. Transfert SFTP vers Socadel..." >> "$LOG_FILE"

# 4. Transfert SFTP/SCP sans mot de passe
scp -P "$SOCADEL_PORT" -i "$SSH_KEY" -o StrictHostKeyChecking=no -o BatchMode=yes "$LOCAL_CSV" "$SOCADEL_USER@$SOCADEL_HOST:$REMOTE_DIR/db_facture.csv" >> "$LOG_FILE" 2>&1

if [ $? -eq 0 ]; then
    echo "$(date) - Succès : Fichier transféré vers Socadel ($REMOTE_DIR/db_facture.csv)." >> "$LOG_FILE"
    rm -f "$LOCAL_CSV"
else
    echo "$(date) - ERREUR : Échec du transfert SFTP vers Socadel." >> "$LOG_FILE"
    exit 1
fi
