import * as os from 'os';
import { conversationSearchDir, resolveAgentKind, shouldShowResumeWarning, supportsConfigDir } from './AgentProfile';
import type { AgentKind } from './types';
import { App, PluginSettingTab, Setting, Notice } from 'obsidian';
import type ClaudeCodeTabsPlugin from './main';
import type { CliProfile, SessionListDensity } from './types';
import { DEFAULT_TERMINAL_FONT_FAMILY } from './types';
import { SPECIAL_CLI_ID_DEFAULT_SHELL } from './SessionManager';
import { listGhosttyThemes } from './GhosttyThemeLoader';
import { normalizeCliId } from './utils';

function parseArgsInput(value: string): string[] {
	return value
		.split(/\s+/)
		.map((part) => part.trim())
		.filter(Boolean);
}

function formatArgsInput(args: string[]): string {
	return args.join(' ');
}

function createNewCliProfile(existingProfiles: CliProfile[]): CliProfile {
	const baseId = 'custom-cli';
	let candidateId = baseId;
	let suffix = 2;
	const existingIds = new Set(existingProfiles.map((profile) => profile.id));
	while (existingIds.has(candidateId)) {
		candidateId = `${baseId}-${suffix}`;
		suffix += 1;
	}

	return {
		id: candidateId,
		displayName: `Custom CLI ${existingProfiles.length + 1}`,
		executablePath: candidateId,
		defaultArgs: [],
		supportsResume: false,
		resumeArgs: []
	};
}

export class ClaudeCodeTabsSettingTab extends PluginSettingTab {
	plugin: ClaudeCodeTabsPlugin;

	constructor(app: App, plugin: ClaudeCodeTabsPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private async saveAndRefresh(): Promise<void> {
		await this.plugin.saveSettings();
		this.display();
	}

	display(): void {
		const { containerEl } = this;
		const profiles = this.plugin.settings.cliProfiles;

		containerEl.empty();
		new Setting(containerEl).setName('Agent CLI tabs').setHeading();

		new Setting(containerEl)
			.setName('Default CLI for new tabs')
			.setDesc('Preselected target when opening a new session tab')
			.addDropdown((dropdown) => {
				for (const profile of profiles) {
					dropdown.addOption(profile.id, `${profile.displayName} (${profile.id})`);
				}
				dropdown.addOption(SPECIAL_CLI_ID_DEFAULT_SHELL, 'Default shell');
				dropdown
					.setValue(this.plugin.settings.defaultCliId)
					.onChange(async (value) => {
						this.plugin.settings.defaultCliId = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl).setName('CLI profiles').setHeading();

		new Setting(containerEl)
			.setName('Add CLI profile')
			.setDesc('Add another agent CLI profile')
			.addButton((button) =>
				button.setButtonText('Add')
					.onClick(async () => {
						this.plugin.settings.cliProfiles.push(createNewCliProfile(profiles));
						await this.saveAndRefresh();
					})
			);

		for (const profile of profiles) {
			new Setting(containerEl).setName(`${profile.displayName} (${profile.id})`).setHeading();

			new Setting(containerEl)
				.setName('Display name')
				.setDesc('Name shown in CLI selection UI')
				.addText((text) => text
					.setPlaceholder('My CLI')
					.setValue(profile.displayName)
					.onChange(async (value) => {
						profile.displayName = value.trim() || profile.id;
						await this.plugin.saveSettings();
					}));

			new Setting(containerEl)
				.setName('CLI ID')
				.setDesc('Internal identifier (lowercase letters, numbers, "-" and "_")')
				.addText((text) => text
					.setPlaceholder('My-cli')
					.setValue(profile.id)
					.onChange(async (value) => {
						const currentId = profile.id;
						const nextId = normalizeCliId(value);
						if (!nextId) return;
						const hasDuplicate = profiles.some((item) => item !== profile && item.id === nextId);
						if (hasDuplicate) {
							new Notice(`CLI ID "${nextId}" already exists.`);
							return;
						}
						profile.id = nextId;
						if (this.plugin.settings.defaultCliId === currentId) {
							this.plugin.settings.defaultCliId = nextId;
						}
						await this.saveAndRefresh();
					}));

			new Setting(containerEl)
				.setName('Executable path')
				.setDesc('Path to this CLI executable')
				.addText((text) => text
					.setPlaceholder(profile.id)
					.setValue(profile.executablePath)
					.onChange(async (value) => {
						profile.executablePath = value.trim() || profile.id;
						renderAgentSettings();
						await this.plugin.saveSettings();
					}));

			const agentLabels = { claude: 'Claude', codex: 'Codex', none: 'None', grok: 'Grok', agy: 'agy' };
			const agentSetting = new Setting(containerEl)
				.setName('Agent kind')
				.addDropdown((dropdown) => dropdown
					.addOption('auto', 'Auto detect')
					.addOptions(agentLabels)
					.setValue(profile.agentKind ?? 'auto')
					.onChange(async (value) => {
						profile.agentKind = value as AgentKind;
						renderAgentSettings();
						await this.plugin.saveSettings();
					}));

			const configDirContainer = containerEl.createDiv();
			const renderAgentSettings = () => {
				const kind = resolveAgentKind(profile);
				const label = agentLabels[kind];
				const description = 'Controls conversation resume, agent hooks, and screen detection.';
				agentSetting.setDesc((profile.agentKind ?? 'auto') === 'auto'
					? `Auto detect: ${label}. ${description}` : description);
				resumeWarning.toggleClass('is-hidden', !shouldShowResumeWarning(profile));

				configDirContainer.empty();
				if (!supportsConfigDir(kind)) return;
				const configSetting = new Setting(configDirContainer)
					.setName('Configuration directory')
					.addText((text) => text
						.setPlaceholder(kind === 'claude' ? '~/.claude' : '~/.codex')
						.setValue(profile.configDir ?? '')
						.onChange(async (value) => {
							profile.configDir = value.trim() || undefined;
							updateSearchDir();
							await this.plugin.saveSettings();
						}));
				const updateSearchDir = () => {
					const dir = conversationSearchDir(profile, os.homedir());
					const lookup = dir ? `Enter the same configuration directory your wrapper uses. TAT looks for conversations in ${dir}.`
						: 'The saved resume strategy disables conversation lookup.';
					configSetting.setDesc(`${lookup} A non-default absolute directory also applies at launch.`);
				};
				updateSearchDir();
			};

			new Setting(containerEl)
				.setName('Default args')
				.setDesc('Space-separated arguments automatically added for this CLI')
				.addText((text) => text
					.setPlaceholder('--flag value')
					.setValue(formatArgsInput(profile.defaultArgs))
					.onChange(async (value) => {
						profile.defaultArgs = parseArgsInput(value);
						await this.plugin.saveSettings();
					}));

			new Setting(containerEl)
				.setName('Supports resume')
				.setDesc('Enable restart in continue/resume mode for this CLI')
				.addToggle((toggle) => toggle
					.setValue(profile.supportsResume)
					.onChange(async (value) => {
						profile.supportsResume = value;
						resumeWarning.toggleClass('is-hidden', !shouldShowResumeWarning(profile));
						await this.plugin.saveSettings();
					}));

			const resumeWarning = containerEl.createDiv({
				cls: 'tat-resume-warning',
				text: 'Resume only passes the resume args, so it cannot return to a specific conversation. If this command runs Claude Code or Codex, choose that agent kind.'
			});
			renderAgentSettings();

			new Setting(containerEl)
				.setName('Resume args')
				.setDesc('Space-separated arguments used for continue/resume mode')
				.addText((text) => text
					.setPlaceholder('--resume')
					.setValue(formatArgsInput(profile.resumeArgs))
					.onChange(async (value) => {
						profile.resumeArgs = parseArgsInput(value);
						await this.plugin.saveSettings();
					}));

			new Setting(containerEl)
				.setName('Remove this profile')
				.setDesc('Delete this CLI profile')
				.addButton((button) =>
					button.setWarning()
						.setButtonText('Remove')
						.onClick(async () => {
							if (profiles.length <= 1) {
								new Notice('At least one CLI profile is required.');
								return;
							}
							this.plugin.settings.cliProfiles = profiles.filter((item) => item !== profile);
							if (this.plugin.settings.defaultCliId === profile.id) {
								this.plugin.settings.defaultCliId = this.plugin.settings.cliProfiles[0].id;
							}
							await this.saveAndRefresh();
						})
				);
		}

		new Setting(containerEl).setName('Session sidebar').setHeading();

		new Setting(containerEl)
			.setName('Session list density')
			.setDesc('How much detail each session shows in the sidebar. Compact fits the most sessions; normal adds a one-line subtitle. Full detail is always on the hover tooltip.')
			.addDropdown((dropdown) => {
				dropdown.addOption('compact', 'Compact');
				dropdown.addOption('normal', 'Normal');
				dropdown
					.setValue(this.plugin.settings.sessionListDensity)
					.onChange(async (value) => {
						this.plugin.settings.sessionListDensity = value as SessionListDensity;
						await this.plugin.saveSettings();
						this.plugin.refreshSessionSidebars();
					});
			});

		new Setting(containerEl).setName('Keyboard').setHeading();

		new Setting(containerEl)
			.setName('Shift+Enter inserts a new line')
			.setDesc('Sends Option+Enter (Esc then Return), which Claude Code reads as a new line. Turn off to make Shift+Enter submit like Enter.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.shiftEnterNewline)
				.onChange(async (value) => {
					this.plugin.settings.shiftEnterNewline = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('macOS line navigation keys')
			.setDesc('Cmd+Left and Cmd+Right move to the start and end of the line. Option+Left and Option+Right move by word. Turn off to leave Cmd shortcuts to Obsidian and restore default word navigation.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.macLineNavigation)
				.onChange(async (value) => {
					this.plugin.settings.macLineNavigation = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl).setName('Terminal appearance').setHeading();

		const ghosttyThemes = listGhosttyThemes();
		new Setting(containerEl)
			.setName('Terminal color theme')
			.setDesc(ghosttyThemes.length > 0
				? `Select a Ghostty theme (${ghosttyThemes.length} available). Empty = built-in dark.`
				: 'No Ghostty themes found. Install Ghostty or place themes in ~/.config/ghostty/themes/')
			.addDropdown((dropdown) => {
				dropdown.addOption('', '(default dark)');
				for (const name of ghosttyThemes) {
					dropdown.addOption(name, name);
				}
				dropdown
					.setValue(this.plugin.settings.terminalThemeName)
					.onChange(async (value) => {
						this.plugin.settings.terminalThemeName = value;
						await this.plugin.saveSettings();
						this.plugin.applyTerminalAppearanceToOpenSessions();
					});
			});

		new Setting(containerEl)
			.setName('Default font size')
			.setDesc('Default terminal font size in pixels (8-32)')
			.addSlider((slider) => slider
				.setLimits(8, 32, 1)
				.setValue(this.plugin.settings.defaultFontSize)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.defaultFontSize = value;
					await this.plugin.saveSettings();
					this.plugin.applyTerminalAppearanceToOpenSessions({ resetFontSize: true });
				}));

		new Setting(containerEl)
			.setName('Terminal font family')
			.setDesc('CSS font-family value for terminal rendering')
			.addText((text) => text
				.setPlaceholder(DEFAULT_TERMINAL_FONT_FAMILY)
				.setValue(this.plugin.settings.terminalFontFamily)
				.onChange(async (value) => {
					const trimmed = value.trim();
					this.plugin.settings.terminalFontFamily =
						trimmed || DEFAULT_TERMINAL_FONT_FAMILY;
					await this.plugin.saveSettings();
					this.plugin.applyTerminalAppearanceToOpenSessions();
				}));

		new Setting(containerEl)
			.setName('Use custom block glyphs')
			.setDesc('Toggle xterm block-character rendering. If box/ASCII art looks split, turn this on.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.terminalCustomGlyphs)
				.onChange(async (value) => {
					this.plugin.settings.terminalCustomGlyphs = value;
					await this.plugin.saveSettings();
					this.plugin.applyTerminalAppearanceToOpenSessions();
				}));

		new Setting(containerEl)
			.setName('Use WebGL renderer')
			.setDesc(
				'GPU-accelerated terminal rendering. Turn off if you see garbled or stale ' +
				'characters, especially with CJK text or across multiple tabs — a known ' +
				'xterm.js bug (xtermjs/xterm.js#6014) where tabs sharing a glyph cache can ' +
				"corrupt each other. Off uses xterm's DOM renderer instead."
			)
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableWebglRenderer)
				.onChange(async (value) => {
					this.plugin.settings.enableWebglRenderer = value;
					await this.plugin.saveSettings();
					this.plugin.applyTerminalAppearanceToOpenSessions();
				}));

		new Setting(containerEl)
			.setName('Sync terminal clipboard')
			.setDesc('Forward terminal copy events to system clipboard.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableOsc52ClipboardSync)
				.onChange(async (value) => {
					this.plugin.settings.enableOsc52ClipboardSync = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Track shell directory')
			.setDesc('Report the shell\'s current directory so a restored tab reopens there. Applies to zsh; takes effect on the next session start.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableShellCwdTracking)
				.onChange(async (value) => {
					this.plugin.settings.enableShellCwdTracking = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl).setName('Agent hook notifications').setHeading();

		new Setting(containerEl)
			.setName('Install managed hooks')
			.setDesc('Write ~/.grok/hooks/terminal-agent-tabs.json on Grok launch and add the terminal-agent-tabs entry to ~/.gemini/config/hooks.json on agy launch. The hook command runs only inside TAT tabs. Turn off to leave files untouched and disable tracking in new Grok and agy tabs.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.installManagedHooks)
				.onChange(async value => {
					this.plugin.settings.installManagedHooks = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Enable hook notifications')
			.setDesc('Show Obsidian notices from events emitted by CLI hooks.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableHookNotifications)
				.onChange(async (value) => {
					this.plugin.settings.enableHookNotifications = value;
					await this.plugin.saveSettings();
					this.plugin.restartHookEventMonitor();
				}));

		new Setting(containerEl)
			.setName('Play notification sound')
			.setDesc('Play a short sound when hook notifications are shown.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableHookNotificationSound)
				.onChange(async (value) => {
					this.plugin.settings.enableHookNotificationSound = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Hook events file path')
			.setDesc(`Path to JSONL event file (empty = default: ${this.plugin.getDefaultHookEventsFilePath()})`)
			.addText((text) => text
				.setPlaceholder(this.plugin.getDefaultHookEventsFilePath())
				.setValue(this.plugin.settings.hookEventsFilePath)
				.onChange(async (value) => {
					this.plugin.settings.hookEventsFilePath = value.trim();
					await this.plugin.saveSettings();
					this.plugin.restartHookEventMonitor();
				}));

		new Setting(containerEl)
			.setName('Hook poll interval (ms)')
			.setDesc('How often to scan hook event file for new lines.')
			.addSlider((slider) => slider
				.setLimits(250, 10000, 250)
				.setValue(this.plugin.settings.hookEventsPollIntervalMs)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.hookEventsPollIntervalMs = Math.max(250, Math.min(10000, Math.floor(value)));
					await this.plugin.saveSettings();
					this.plugin.restartHookEventMonitor();
				}));

		new Setting(containerEl).setName('Agent event log').setHeading();

		new Setting(containerEl)
			.setName('Record notification events')
			.setDesc('Write permission and idle prompts to the event log. Turning this off also disables the related notifications.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.hookLogNotificationEnabled)
				.onChange(async (value) => {
					this.plugin.settings.hookLogNotificationEnabled = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Record turn-complete events')
			.setDesc('Write turn completion events to the event log.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.hookLogStopEnabled)
				.onChange(async (value) => {
					this.plugin.settings.hookLogStopEnabled = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Record tool-use events')
			.setDesc('Write an entry every time a tool runs. Very high frequency and the largest contributor to log growth, so this is off by default.')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.hookLogPreToolUseEnabled)
				.onChange(async (value) => {
					this.plugin.settings.hookLogPreToolUseEnabled = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Log rotation size')
			.setDesc('Rotate the event log once it reaches this size, in megabytes.')
			.addSlider((slider) => slider
				.setLimits(1, 50, 1)
				.setValue(this.plugin.settings.hookLogMaxSizeMb)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.hookLogMaxSizeMb = value;
					await this.plugin.saveSettings();
					this.plugin.restartHookEventMonitor();
				}));

		new Setting(containerEl)
			.setName('Log rotation backups to keep')
			.setDesc('Number of rotated log files to retain before the oldest is deleted.')
			.addSlider((slider) => slider
				.setLimits(1, 5, 1)
				.setValue(this.plugin.settings.hookLogMaxGenerations)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.hookLogMaxGenerations = value;
					await this.plugin.saveSettings();
					this.plugin.restartHookEventMonitor();
				}));

		new Setting(containerEl).setName('Send selection').setHeading();

		new Setting(containerEl)
			.setName('Wrap selection in code block')
			.setDesc('Wrap selected text in a code block when sending to active CLI')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.wrapSelectionInCodeBlock)
				.onChange(async (value) => {
					this.plugin.settings.wrapSelectionInCodeBlock = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Include note path')
			.setDesc('Prepend the note file path when sending selection to active CLI')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.includeNotePathInSelectionSend)
				.onChange(async (value) => {
					this.plugin.settings.includeNotePathInSelectionSend = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl).setName('Debug').setHeading();

		new Setting(containerEl)
			.setName('Enable debug logging')
			.setDesc('Write terminal output to per-session log files (disable when not needed)')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.enableDebugLogging)
				.onChange(async (value) => {
					this.plugin.settings.enableDebugLogging = value;
					await this.plugin.saveSettings();
				}));
	}
}
