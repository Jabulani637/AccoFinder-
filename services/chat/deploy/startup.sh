#!/bin/sh
# acco-chat-588 startup with run log.
cd /home/site/wwwroot || exit 1
export PYTHONPATH=/home/site/wwwroot/vendor
export PYTHONUNBUFFERED=1
LOG=/home/LogFiles/app-run.log
{
  echo "=== $(date -u) boot"
  echo "python3: $(command -v python3) $(python3 -V 2>&1)"
  if [ ! -f vendor/fastapi/__init__.py ]; then
    echo "vendor missing; installing"
    python3 -m pip install --no-cache-dir --target vendor -r requirements.txt
  fi
  # Azure Database for PostgreSQL presents a DigiCert chain; psycopg runs sslmode=verify-full
  # for a remote host and looks for ~/.postgresql/root.crt.
  if [ ! -s /root/.postgresql/root.crt ]; then
    mkdir -p /root/.postgresql
    curl -fsS -m 30 -o /root/.postgresql/root.crt https://cacerts.digicert.com/DigiCertGlobalRootCA.crt.pem || true
    curl -fsS -m 30 https://cacerts.digicert.com/DigiCertGlobalRootG2.crt.pem >> /root/.postgresql/root.crt 2>/dev/null || true
    echo "root.crt bytes: $(wc -c < /root/.postgresql/root.crt 2>/dev/null)"
  fi
  echo "--- import probe"
  python3 -c "import fastapi, uvicorn, psycopg; print('imports ok')" 2>&1
  echo "--- exec uvicorn"
  # The appsvc/python image probes port 8000 regardless of WEBSITES_PORT; bind there.
  exec python3 -m uvicorn app.main:app --host 0.0.0.0 --port 8000
} > "$LOG" 2>&1
echo "wrapped exit=$?" >> "$LOG"
