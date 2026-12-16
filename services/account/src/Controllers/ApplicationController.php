<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Models\User;
use AccoFinder\Services\AuthService;
use AccoFinder\Services\RoleApplicationService;

/**
 * The application API a signed-in member uses: read my desk states, submit one, withdraw one, see my document.
 *
 * Everything here is cookie-authenticated and *about the caller* — there is no `user_id` in any of these
 * routes, because the moment an application endpoint accepts one it is a way to file paperwork against a
 * stranger. The reviewer's side lives in InternalController behind X-Internal-Token, where the applicant is
 * named by the application id rather than by whoever is asking.
 *
 * The form is submitted as multipart/form-data when a document is attached, and as JSON when it is not — the
 * same shape every other AccoFinder desk already uses, so the browser code is a `fetch` either way.
 */
final class ApplicationController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly RoleApplicationService $applications,
        private readonly Config $config,
    ) {
    }

    /** GET /api/applications → {applications: {host: {...}, provider: {...}}} */
    public function mine(Request $request): Response
    {
        return Response::json(['applications' => $this->applications->mine($this->member($request))]);
    }

    /** GET /api/applications/:kind → the application a member already has, plus its state. */
    public function show(Request $request): Response
    {
        $kind = $this->kind($request);

        return Response::json([
            'applications' => $this->applications->mine($this->member($request))[$kind],
        ]);
    }

    /** POST /api/applications/:kind → 200 {application} */
    public function submit(Request $request): Response
    {
        $kind = $this->kind($request);
        $input = $request->all();
        $asDraft = ($request->stringInput('save') ?? '') === 'draft'
            || strtolower(trim((string) ($input['save'] ?? ''))) === 'draft';

        return Response::json($this->applications->submit(
            $this->member($request),
            $kind,
            $input,
            $request->files(),
            $asDraft,
        ));
    }

    /** POST /api/applications/:kind/withdraw → {application} */
    public function withdraw(Request $request): Response
    {
        return Response::json($this->applications->withdraw(
            $this->member($request),
            $this->kind($request),
        ));
    }

    /**
     * GET /api/applications/:kind/document — the file the member sent.
     *
     * Served inline so a phone can open the PDF it just uploaded, and behind the member's own session so the
     * deed of one landlord is never reachable by another. `noindex`/private because a document that ends up in
     * a search index has left the platform through a door nobody opened.
     */
    public function document(Request $request): Response
    {
        $file = $this->applications->memberDocument($this->member($request), $this->kind($request));

        return Response::file($file['path'], $file['mime'], $file['name'])
            ->withHeader('Cache-Control', 'private, no-store')
            ->withHeader('X-Content-Type-Options', 'nosniff');
    }

    /** The signed-in member, or 401 with the way back to a session. */
    private function member(Request $request): User
    {
        $user = $this->auth->authenticate($request->cookie($this->config->sessionCookieName()));
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in before applying — an application is made by an account, not by a form.');
        }

        return $user;
    }

    private function kind(Request $request): string
    {
        $kind = strtolower(trim((string) $request->param('kind', '')));
        if (!in_array($kind, ['host', 'provider'], true)) {
            throw HttpException::notFound('An application is either host or provider.');
        }

        return $kind;
    }
}
