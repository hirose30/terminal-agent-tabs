/** Only classify a known dismissible picker as an announcement. A visible
 * composer is not evidence against it (Codex draws both at once). */
export function startupScreen(screen: string): string | undefined {
	const text = screen.replace(/\s+/g, ' ').replace(/’/g, "'");
	const trust = text.match(/Do you trust (?:the contents of this (?:directory|project)|the files in this folder|this (?:folder|directory|workspace))\?/i);
	if ((trust || /Quick safety check:|Do you trust the files in this directory\?/i.test(text))
		&& /\bYes, (?:proceed|continue|I trust (?:this|the) (?:folder|directory|workspace|files))/i.test(text)
		&& /\bNo, (?:quit|exit|I don't trust)|enter (?:to )?confirm/i.test(text)) {
		return 'Confirmation: folder trust';
	}
	const picker = /^\s*[│┃]?\s*[›❯>]\s*(?:\d+\.|sign in|log in|accept|agree|yes|I agree|continue with)/im.test(screen);
	if (picker && /\b(?:sign in with|log in with|choose (?:a |your )?login method|select an account)\b/i.test(text)) {
		return 'Confirmation: sign-in';
	}
	if ((picker || /\[y\/n\]/i.test(text)) && /\b(?:do you consent|accept (?:the )?terms|I agree to|consent to)\b/i.test(text)) {
		return 'Confirmation: consent';
	}
	const recap = text.match(/Your \d{4} Codex Recap/);
	if (recap && /[›>]\s*(?:Watch now|Don't ask again)/i.test(text)
		&& /Watch now\s+[›>]?\s*Don't ask again/i.test(text) && /\besc dismiss\b/i.test(text)) {
		return 'Announcement: ' + recap[0];
	}
	return undefined;
}
