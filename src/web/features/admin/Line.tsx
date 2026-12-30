import { useIsMutating, useQuery } from "@tanstack/react-query";
import { Fragment } from "react";
import type { Settings } from "../../../shared/api.ts";
import { admin } from "../../data/admin.ts";
import { useT } from "../../i18n/index.tsx";
import { Loaded, useOnline } from "./common.tsx";
import { LineChannel, useLineEditor } from "./LineChannel.tsx";
import { LineDisconnect } from "./LineDisconnect.tsx";
import { LineLogin } from "./LineLogin.tsx";
import { LineMenu } from "./LineMenu.tsx";
import { LinePhotos } from "./LinePhotos.tsx";
import { lineActionKey } from "./lineActions.tsx";
import { lineConnected } from "./lineForm.ts";
import { generalSettingsKey } from "./SettingEditor.tsx";

function Controls({ line, preferences }: Pick<Settings, "line" | "preferences">) {
	const editor = useLineEditor(line);
	const busy = useIsMutating({ mutationKey: lineActionKey });
	const disabled = !useOnline() || !!busy || editor.isPending;
	const credentials = !!line.channelId && line.hasSecret;
	const { loginChannelId, liffId } = line.liff;
	const connected = lineConnected(line);
	return (
		<fieldset disabled={disabled} className="grid min-w-0 grid-cols-1 gap-4">
			<LineChannel connected={connected} view={line} editor={editor} credentials={credentials} />
			<fieldset disabled={editor.dirty} className="grid min-w-0 grid-cols-1 gap-5 empty:hidden">
				{credentials && (
					// What was read or chosen for one channel goes with it.
					<Fragment key={line.channelId}>
						<LinePhotos view={line} />
						<LineMenu view={line} language={preferences.language} />
					</Fragment>
				)}
				{loginChannelId && liffId && <LineLogin view={line} />}
				{connected && <LineDisconnect view={line} reset={editor.reset} />}
			</fieldset>
		</fieldset>
	);
}

export function Line() {
	const t = useT();
	const settings = useQuery({ queryKey: generalSettingsKey, queryFn: admin.settings });
	return (
		<>
			<p>{t("line.privacy")}</p>
			<p>{t("line.emulator")}</p>
			<Loaded query={settings}>
				{({ line, preferences }) => <Controls line={line} preferences={preferences} />}
			</Loaded>
		</>
	);
}
