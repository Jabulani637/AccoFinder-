'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * DocumentController — the compliance vault page plus the file endpoints. A housekeeper
 * never opens it: staff contracts and insurance policies are not his to read.
 */
class DocumentController {
  constructor({ vault, files, config }) {
    this.vault = vault;
    this.files = files;
    this.config = config;
    this.uploader = files.uploader('document');
  }

  assertVault(scope) {
    if (scope.isHousekeeper) throw HttpError.forbidden('The document vault is for the owner and managers');
  }

  render = async (req, res, { status = 200, error = null, form = {} } = {}) => {
    this.assertVault(req.scope);
    const data = await this.vault.list(req.scope, String(req.query.category || ''));
    return res.status(status).render('documents', {
      title: 'Document vault',
      user: req.user,
      scope: req.scope,
      ...data,
      error,
      form,
      maxMb: Math.round(this.config.documentMaxBytes / (1024 * 1024)),
      active: 'documents',
    });
  };

  page = async (req, res) => this.render(req, res);

  upload = async (req, res) => {
    this.assertVault(req.scope);
    let file = null;
    try {
      file = await this.uploader(req, res);
      await this.vault.upload(req.scope, req.body, file, req.user.id);
      return res.redirect(303, '/documents');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message, form: req.body || {} });
      }
      throw err;
    }
  };

  file = async (req, res) => {
    this.assertVault(req.scope);
    const id = Number.parseInt(req.params.id, 10) || 0;
    const { row, path } = await this.vault.open(req.scope, id);
    res.setHeader('Content-Type', row.mime || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(row.original_name || 'document')}`,
    );
    return res.sendFile(path, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) res.status(404).send('Document file is missing');
    });
  };

  remove = async (req, res) => {
    this.assertVault(req.scope);
    const id = Number.parseInt(req.params.id, 10) || 0;
    await this.vault.remove(req.scope, id);
    return res.redirect(303, '/documents');
  };
}

module.exports = { DocumentController };
