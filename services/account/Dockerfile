# The identity service as a container image.
#
# This replaced the "PHP runtime on App Service" plan, and the reason is one extension.
# src/Core/Database.php connects with a `pgsql:` DSN, so it needs pdo_pgsql, and nobody has
# verified that Microsoft's built-in App Service PHP image ships it — the documentation promises
# "the most commonly used extensions" and then explains how to add others (docs/deploy-azure.md
# stage 6.3 used to call this the one genuine unknown in the plan). In an image you control, it is
# a build step that either compiles or fails. Choosing the container also settles three smaller
# things in the same move: the nginx-versus-.htaccess docroot problem, the version of PHP itself,
# and the fact that a zip deploy gives you no way to prove what is installed.
#
# Build it from the REPOSITORY ROOT, not from services/account:
#
#     docker build -f services/account/Dockerfile -t acco-account .
#
# The context has to be the root because the image needs two things that live two different places:
# the service, and shared/ui — the design system every AccoFinder page loads at /static, which a
# deployed site cannot reach by walking up from its own folder. Nothing else in the context is
# copied, and .dockerignore keeps secrets and machine state out of what is.
#
# The registry push and the deploy both happen in .github/workflows/account.yml. This PC has no
# Docker, which is deliberate: the image is built by the pipeline, the same way every other
# service's artefact is built by its pipeline.
#
# PHP 8.4, not the 8.3 the portal's runtime picker offers: as of this writing 8.3 is in
# security-fixes-only, and the local PHP on the machine this was developed against is 8.4.25. The
# code asks for nothing 8.4 changed, so if a deprecation ever surfaces in the container log,
# reverting is one word on the line below.

FROM php:8.4-apache

# --------------------------------------------------------------------------- extensions
# libpq-dev is a build dependency (pdo_pgsql compiles against its headers); the runtime needs only
# libpq5, which apt installs alongside it, so it survives the purge-free clean above. The `php -m`
# line is not decoration: grep exits non-zero when pdo_pgsql is missing, which fails the build here
# rather than producing an image that 500s on its first database query.
# opcache is already compiled into the image; docker-php-ext-enable only switches it on, and the
# memory settings for it live in deploy/acco.ini.
# The last line is evidence, not a gate: new passwords are hashed with Argon2id when the runtime
# offers it and bcrypt when it does not (AuthService::passwordScheme), so a missing argon2 is a
# slower fallback rather than a failed build — but the build log now says which one this image is,
# which is the thing nobody could check before, because nobody has Docker on the dev box.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq-dev \
    && docker-php-ext-install pdo_pgsql \
    && docker-php-ext-enable opcache \
    && php -m | grep -qi '^pdo_pgsql$' \
    && php -r 'echo "password hashing: argon2id=", defined("PASSWORD_ARGON2ID") ? "yes" : "no", " bcrypt=yes\n";' \
    && rm -rf /var/lib/apt/lists/*

# ------------------------------------------------------------------------------- apache
# The stock 000-default site serves /var/www/html on port 80. Disabling it, rather than editing it,
# keeps deploy/apache-acco.conf as the only place the port and the docroot are written down — that
# file is commented with the reason each of its directives exists.
# rewrite is what makes the two .htaccess files work; without it the /api/* URLs are 404s and the
# home page looks fine, which is a bad way to find out.
RUN a2enmod rewrite \
    && a2enmod headers \
    && a2dissite 000-default \
    && rm -f /etc/apache2/sites-enabled/000-default.conf

COPY services/account/deploy/apache-acco.conf /etc/apache2/sites-enabled/acco.conf
COPY services/account/deploy/acco.ini /usr/local/etc/php/conf.d/acco.ini

# --------------------------------------------------------------------------------- code
# .env and .env.sample do not come: .dockerignore excludes `**/.env*` from anywhere in the context,
# because an image is a downloadable artefact and those two files hold live development credentials
# and this repository's shared internal token. Both values arrive as App Settings instead, and
# src/Core/Config.php already lets a real environment variable win over a file.
COPY services/account /var/www/html

# The design system, into the docroot. Under `php -S` the dev router resolves shared/ui from the
# repository; a container has no repository above its own files, so the copy is the artefact's job —
# the same reason scripts/package-account-deploy.mjs does it for the zip.
COPY shared/ui /var/www/html/public/static

# Apache's worker is www-data and the files land as root. Nothing in this service writes to its own
# directory (sessions are database rows, logs go to stdout), so this is not about permissions the
# application needs — it is about not leaving a root-owned tree that a future feature has to ask for.
RUN chown -R www-data:www-data /var/www/html

# The site config now carries the header set and a ServerTokens line, so a typo in it would otherwise
# surface as a container that starts and answers nothing -- on the one desk every sign-in passes
# through. configtest turns that into a failed build instead of a down desk. It runs after the COPY and
# the chown above so the document root it checks exists, and it does not start Apache.
RUN apache2ctl configtest

# The first round of this change went green on all three counts -- build, push, pin -- and the desk
# still sent no header. `Header` belongs to mod_headers, and the Header lines sit inside
# <IfModule mod_headers.c> on purpose so a missing module cannot down the desk; the price of that
# safety is that a missing module is also silent. ServerTokens is a core directive, so the 17:47Z
# reading of `Server: Apache` proved the file was live while the header set was being skipped around
# it. This line makes the skip a build failure, and prints the module list into the log either way.
RUN apache2ctl -M 2>&1 | grep -q headers_module \
    || { apache2ctl -M 2>&1; \
         echo 'FAIL: mod_headers is not loaded, so every Header line in'; \
         echo 'FAIL: deploy/apache-acco.conf is being skipped by <IfModule mod_headers.c>.'; \
         exit 1; }

# Documentation, mostly: App Service reaches a container on 8080 whatever this line says, and the
# PORT variable the Node services read is not what decides anything here — the image listens on the
# platform's fixed container port. That asymmetry is worth knowing when reading stage 6.1.
EXPOSE 8080

# No ENTRYPOINT or CMD override: php:8.4-apache's own command is apache2-foreground, which runs in
# the foreground, reads the configuration above, and is exactly what App Service expects from an
# image with no startup command set. If the portal ever shows a container that started and answered
# nothing, `apache2-foreground` is the startup command to type, not a new line here.
