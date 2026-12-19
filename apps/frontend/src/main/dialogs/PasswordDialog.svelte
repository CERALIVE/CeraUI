<!--
  PasswordDialog.svelte — set the device LAN/web-interface password (Task 25).

  New password (min 8) + confirmation, validated inline. Saves via the auth RPC
  (rpc.auth.setPassword through the savePassword helper). The fields are purely
  local state, so there is nothing for a server push to clobber.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Eye, EyeOff, KeyRound } from '@lucide/svelte';
import { toast } from 'svelte-sonner';

import { AppDialog } from '$lib/components/dialogs';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import { savePassword } from '$lib/helpers/SystemHelper';

interface Props {
	open?: boolean;
}

let { open = $bindable(false) }: Props = $props();

const MIN_LENGTH = 8;

let password = $state('');
let confirm = $state('');
let show = $state(false);
let saving = $state(false);

// Reset the form each time the dialog opens.
let wasOpen = false;
$effect(() => {
	if (open && !wasOpen) {
		password = '';
		confirm = '';
		show = false;
	}
	wasOpen = open;
});

const tooShort = $derived(password.length > 0 && password.length < MIN_LENGTH);
const mismatch = $derived(confirm.length > 0 && confirm !== password);
const canSave = $derived(password.length >= MIN_LENGTH && confirm === password && !saving);

async function save() {
	if (!canSave) return;
	saving = true;
	try {
		const saved = await savePassword(password);
		if (!saved) {
			toast.error(m["advanced.copyFailed"]());
			return;
		}
		toast.success(m["advanced.passwordCopied"]());
		password = '';
		confirm = '';
		show = false;
		open = false;
	} catch (error) {
		console.error('Failed to set device password:', error);
		toast.error(m["advanced.copyFailed"]());
	} finally {
		saving = false;
	}
}
</script>

<AppDialog
	bind:open
	description={m["advanced.lanPasswordTooltip"]()}
	icon={KeyRound}
	onPrimary={save}
	primaryDisabled={!canSave}
	primaryLabel={m["advanced.save"]()}
	closeOnPrimary={false}
	title={m["settings.index.devicePassword"]()}
>
	<div class="space-y-5">
		<!-- New password -->
		<div class="space-y-2">
			<Label class="text-sm font-medium" for="device-password">
				{m["advanced.newPassword"]()}
			</Label>
			<div class="relative">
				<Input
					id="device-password"
					autocomplete="new-password"
					class="pe-11"
					placeholder={m["advanced.newPassword"]()}
					type={show ? 'text' : 'password'}
					bind:value={password}
				/>
				<Button
					aria-label={show ? m["advanced.hidePassword"]() : m["advanced.showPassword"]()}
					class="password-reveal size-8 rounded-md"
					data-touch-target="hit-area"
					onclick={() => (show = !show)}
					size="icon"
					type="button"
					variant="ghost"
				>
					{#if show}
						<EyeOff class="size-4" />
					{:else}
						<Eye class="size-4" />
					{/if}
				</Button>
			</div>
			{#if tooShort}
				<p class="text-destructive flex items-center gap-2 text-sm" role="alert">
					<span class="bg-destructive size-1.5 shrink-0 rounded-full"></span>
					{m["advanced.minLength"]()}
				</p>
			{/if}
		</div>

		<!-- Confirm password -->
		<div class="space-y-2">
			<Label class="text-sm font-medium" for="device-password-confirm">
				{m["settings.dialogs.confirmPassword"]()}
			</Label>
			<Input
				id="device-password-confirm"
				autocomplete="new-password"
				placeholder={m["settings.dialogs.confirmPassword"]()}
				type={show ? 'text' : 'password'}
				bind:value={confirm}
			/>
			{#if mismatch}
				<p class="text-destructive flex items-center gap-2 text-sm" role="alert">
					<span class="bg-destructive size-1.5 shrink-0 rounded-full"></span>
					{m["settings.dialogs.passwordsMismatch"]()}
				</p>
			{/if}
		</div>
	</div>
</AppDialog>
