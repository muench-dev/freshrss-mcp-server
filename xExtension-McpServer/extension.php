<?php
declare(strict_types=1);

final class McpServerExtension extends Minz_Extension {
	public string $account = '';
	public string $issuedToken = '';
	public string $notice = '';
	/** @var array<array-key,array{label:string, hash:string}> */
	public array $tokens = [];

	public function init(): void {
		parent::init();
		$this->registerHook(Minz_HookType::ApiMisc, [$this, 'serve']);
	}

	public function serve(): void {
		require_once __DIR__ . '/McpEndpoint.php';
		require_once __DIR__ . '/McpTools.php';
		$endpoint = new McpEndpoint($this->getVersion());
		$endpoint->serve($this->authenticate(...));
	}

	private function authenticate(string $header): bool {
		if (!preg_match('/^Bearer (fr1\.((?:[a-f0-9]{2}){1,39})\.([a-f0-9]{16})\.[a-f0-9]{64})$/iD', $header, $parts)) {
			return false;
		}
		$username = hex2bin($parts[2]);
		if ($username === false || !FreshRSS_user_Controller::checkUsername($username) || !FreshRSS_user_Controller::userExists($username)) {
			return false;
		}
		$config = FreshRSS_UserConfiguration::getForUser($username);
		$hash = $config?->extensions[$this->getName()]['tokens'][$parts[3]]['hash'] ?? '';
		if (!hash_equals($hash, hash('sha256', $parts[1]))) {
			return false;
		}
		FreshRSS_Context::initUser($username);
		return FreshRSS_Context::hasUserConf() && FreshRSS_Context::userConf()->enabled
			&& hash_equals($hash, $this->getUserConfigurationArray('tokens')[$parts[3]]['hash'] ?? '');
	}

	public function handleConfigureAction(): void {
		parent::handleConfigureAction();
		header('Cache-Control: no-store');
		if (!FreshRSS_Auth::hasAccess('admin') || !Minz_Request::isPost() || !FreshRSS_Auth::isCsrfOk()) {
			return;
		}
		if (!Minz_Request::isHttps()) {
			$this->notice = 'Use HTTPS to manage tokens.';
			return;
		}
		$username = Minz_Request::paramString('account', plaintext: true);
		if (!in_array($username, FreshRSS_user_Controller::listUsers(), true)) {
			$this->notice = 'Select an existing account.';
			return;
		}
		$config = FreshRSS_UserConfiguration::getForUser($username);
		if ($config === null) {
			$this->notice = 'Could not load the account.';
			return;
		}
		$this->account = $username;
		$extensions = $config->extensions;
		$this->tokens = $tokens = $extensions[$this->getName()]['tokens'] ?? [];
		$action = Minz_Request::paramString('operation');
		$token = '';
		if ($action === 'issue') {
			$label = trim(Minz_Request::paramString('label', plaintext: true));
			if (!$config->enabled || $label === '' || mb_strlen($label) > 80) {
				$this->notice = 'Choose an enabled account and enter a client label (1–80 characters).';
				return;
			}
			$id = bin2hex(random_bytes(8));
			$token = 'fr1.' . bin2hex($username) . '.' . $id . '.' . bin2hex(random_bytes(32));
			$tokens[$id] = ['label' => $label, 'hash' => hash('sha256', $token)];
		} elseif ($action === 'revoke') {
			unset($tokens[Minz_Request::paramString('token_id')]);
		} else {
			return;
		}
		$extensions[$this->getName()]['tokens'] = $tokens;
		$config->extensions = $extensions;
		if (!$config->save()) {
			$this->notice = 'Could not save token changes.';
			return;
		}
		$this->tokens = $tokens;
		$this->issuedToken = $token;
		$this->notice = $token === '' ? 'Token revoked.' : 'Copy this token now. It will only be shown once.';
	}
}
