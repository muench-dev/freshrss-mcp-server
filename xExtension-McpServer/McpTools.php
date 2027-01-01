<?php
declare(strict_types=1);

final class McpToolError extends RuntimeException {
}

/**
 * @phpstan-type ToolName 'freshrss_list_categories'|'freshrss_list_feeds'|'freshrss_list_entries'|'freshrss_get_entry'
 * @phpstan-type InputField array{type:'boolean'|'string'|'integer', ...}
 * @phpstan-type Tool array{name:ToolName, inputSchema:array{required:list<string>, properties:array<string,InputField>, ...}, ...}
 * @phpstan-type Summary array{id:string, feed_id:string, title:string, url:?string, published_at:string, read:bool, starred:bool}
 */
final class McpTools {
	private const MAX_TEXT = 12000;
	private const ID = ['type' => 'string', 'pattern' => '^[1-9][0-9]{0,18}$'];
	private const LIMIT = ['type' => 'integer', 'minimum' => 1, 'maximum' => 50, 'default' => 20];

	/**
	 * @template Fields of array<string,mixed>
	 * @param Fields $fields
	 * @param list<string> $required
	 * @return array{type:'object', properties:Fields, required:list<string>, additionalProperties:false}
	 */
	private static function schema(array $fields, array $required): array {
		return ['type' => 'object', 'properties' => $fields, 'required' => $required, 'additionalProperties' => false];
	}

	/** @return array<string,Tool> */
	public static function definitions(): array {
		$text = ['type' => 'string'];
		$flag = ['type' => 'boolean'];
		$page = ['limit' => self::LIMIT, 'cursor' => self::ID + ['description' => 'Use next_cursor from the previous page with the same filters.']];
		$category = ['id' => self::ID, 'name' => $text];
		$entry = [
			'id' => self::ID, 'feed_id' => self::ID, 'title' => $text, 'url' => ['type' => ['string', 'null']],
			'published_at' => $text + ['format' => 'date-time'], 'read' => $flag, 'starred' => $flag,
		];
		$tools = [];
		$definitions = [
			['list_categories', 'List categories by increasing ID.', $page, $category],
			['list_feeds', 'List feeds including hidden subscriptions, optionally in one category.', $page + ['category_id' => self::ID],
				$category + ['category_id' => self::ID]],
			['list_entries', 'List article summaries, newest ingested first. All supplied filters must match.',
				$page + ['feed_id' => self::ID, 'unread' => $flag, 'starred' => $flag], $entry],
			['get_entry', 'Read stored article text (up to 12,000 characters) without marking it read.', ['entry_id' => self::ID],
				$entry + ['content_text' => $text + ['maxLength' => self::MAX_TEXT], 'truncated' => $flag]],
		];
		foreach ($definitions as [$name, $description, $inputs, $fields]) {
			$item = self::schema($fields, array_keys($fields));
			$list = $name !== 'get_entry';
			$name = 'freshrss_' . $name;
			$tools[$name] = [
				'name' => $name, 'description' => $description,
				'annotations' => ['readOnlyHint' => true, 'openWorldHint' => false, 'destructiveHint' => false, 'idempotentHint' => true],
				'inputSchema' => self::schema($inputs, $list ? [] : ['entry_id']),
				'outputSchema' => $list ? self::schema([
					'items' => ['type' => 'array', 'items' => $item],
					'next_cursor' => ['anyOf' => [self::ID, ['type' => 'null']]],
				], ['items', 'next_cursor']) : $item,
			];
		}
		return $tools;
	}

	/**
	 * @param Tool $tool
	 * @param array<string,mixed> $args
	 * @return array<string,mixed>
	 */
	public static function call(array $tool, array $args): array {
		$schema = $tool['inputSchema'];
		if (array_diff($schema['required'], array_keys($args)) !== [] || array_diff_key($args, $schema['properties']) !== []) {
			throw new McpToolError('Missing or unexpected argument. Check the tool input schema.');
		}
		foreach ($args as $field => $value) {
			$valid = match ($schema['properties'][$field]['type']) {
				'boolean' => is_bool($value),
				'integer' => is_int($value) && $value >= self::LIMIT['minimum'] && $value <= self::LIMIT['maximum'],
				'string' => is_string($value) && preg_match('/' . self::ID['pattern'] . '/D', $value) && (string)(int)$value === $value,
			};
			if (!$valid) {
				throw new McpToolError('Invalid ' . $field . '. Use the type and range shown in the tool input schema.');
			}
		}
		if ($tool['name'] === 'freshrss_get_entry') {
			return self::detail($args['entry_id']);
		}
		$limit = $args['limit'] ?? self::LIMIT['default'];
		$cursor = $args['cursor'] ?? '0';
		$items = match ($tool['name']) {
			'freshrss_list_categories' => self::subscriptions(false, null, $cursor, $limit),
			'freshrss_list_feeds' => self::subscriptions(true, $args['category_id'] ?? null, $cursor, $limit),
			'freshrss_list_entries' => self::entries($args, $cursor, $limit),
		};
		$next = count($items) > $limit ? array_pop($items)['id'] : null;
		return ['items' => $items, 'next_cursor' => $next];
	}

	/** @return list<array{id:string, name:string, category_id?:string}> */
	private static function subscriptions(bool $feeds, ?string $category, string $cursor, int $limit): array {
		$rows = $feeds ? FreshRSS_Factory::createFeedDao()->listFeeds() : FreshRSS_Factory::createCategoryDao()->listCategories(false);
		ksort($rows, SORT_NUMERIC);
		$items = [];
		foreach ($rows as $row) {
			if ($row->id() < (int)$cursor || ($category !== null && (string)$row->categoryId() !== $category)) {
				continue;
			}
			$item = ['id' => (string)$row->id()];
			if ($row instanceof FreshRSS_Feed) {
				$item['category_id'] = (string)$row->categoryId();
				// The default name falls back to the private subscription URL.
				$name = $row->name(true) === '' || $row->name(true) === $row->url() ? '' : $row->name();
			} else {
				$name = $row->name();
			}
			$items[] = $item + ['name' => html_entity_decode($name, ENT_QUOTES | ENT_HTML5, 'UTF-8')];
			if (count($items) > $limit) {
				break;
			}
		}
		return $items;
	}

	/**
	 * @param array<string,mixed> $args
	 * @param numeric-string $cursor
	 * @return list<Summary>
	 */
	private static function entries(array $args, string $cursor, int $limit): array {
		$state = FreshRSS_Entry::STATE_ALL;
		if (isset($args['unread'])) {
			$state = $args['unread'] ? FreshRSS_Entry::STATE_NOT_READ : FreshRSS_Entry::STATE_READ;
		}
		if (isset($args['starred'])) {
			$state |= $args['starred'] ? FreshRSS_Entry::STATE_FAVORITE : FreshRSS_Entry::STATE_NOT_FAVORITE;
		}
		$feed = (int)($args['feed_id'] ?? 0);
		$rows = FreshRSS_Factory::createEntryDao()->listWhere($feed === 0 ? 'Z' : 'f', $feed, $state,
			sort: 'id', order: 'DESC', continuation_id: $cursor, limit: $limit + 1);
		$items = [];
		foreach ($rows as $row) {
			$items[] = self::summary($row);
		}
		return $items;
	}

	/** @return Summary */
	private static function summary(FreshRSS_Entry $entry): array {
		$link = html_entity_decode($entry->link(true), ENT_QUOTES | ENT_HTML5, 'UTF-8');
		$url = substr($link, 0, strcspn($link, '?#'));
		if (!filter_var($url, FILTER_VALIDATE_URL) || !in_array(strtolower((string)parse_url($url, PHP_URL_SCHEME)), ['http', 'https'], true)
			|| parse_url($url, PHP_URL_USER) !== null) {
			$url = null;
		}
		return [
			'id' => $entry->id(), 'feed_id' => (string)$entry->feedId(),
			'title' => $entry->title(true) === $entry->guid() ? '' : html_entity_decode($entry->title(true), ENT_QUOTES | ENT_HTML5, 'UTF-8'),
			'url' => $url, 'published_at' => gmdate('Y-m-d\TH:i:s\Z', $entry->date(true)),
			'read' => (bool)$entry->isRead(), 'starred' => (bool)$entry->isFavorite(),
		];
	}

	/** @return array<string,string|bool|null> */
	private static function detail(string $id): array {
		$entry = FreshRSS_Factory::createEntryDao()->searchById($id);
		if ($entry === null) {
			throw new McpToolError('Article not found. Use an ID from freshrss_list_entries.');
		}
		$doc = new DOMDocument();
		$doc->loadHTML('<meta charset="utf-8"><body>' . $entry->content(false), LIBXML_NONET | LIBXML_NOERROR | LIBXML_NOWARNING);
		$xpath = new DOMXPath($doc);
		foreach ($xpath->query('//script|//style|//template|//noscript') as $node) {
			$node->parentNode?->removeChild($node);
		}
		foreach ($xpath->query('//br|//p|//div|//li|//h1|//h2|//h3|//tr') as $node) {
			$node->appendChild($doc->createTextNode("\n"));
		}
		$text = trim($doc->textContent);
		return self::summary($entry) + [
			'content_text' => mb_substr($text, 0, self::MAX_TEXT, 'UTF-8'),
			'truncated' => mb_strlen($text, 'UTF-8') > self::MAX_TEXT,
		];
	}
}
