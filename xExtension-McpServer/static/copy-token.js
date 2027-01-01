'use strict';

{
	const token = document.getElementById('mcp-token');
	const button = document.getElementById('mcp-copy-token');
	const status = document.getElementById('mcp-copy-status');

	button.addEventListener('click', async () => {
		status.textContent = '';
		try {
			await navigator.clipboard.writeText(token.value);
			status.textContent = 'Token copied.';
		} catch {
			token.focus();
			token.select();
			status.textContent = 'Clipboard unavailable. Copy the selected token manually.';
		}
	});
	button.disabled = false;
}
