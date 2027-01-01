import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';
import { fileLinkLocation } from '../shared/file-links.js';

export function contextMenuItems(
    params: Pick<ContextMenuParams, 'linkURL' | 'isEditable' | 'editFlags'>,
    rendererUrl: string,
    copyText: (text: string) => void,
): MenuItemConstructorOptions[] {
    const items: MenuItemConstructorOptions[] = [];

    if (params.linkURL) {
        const target = URL.parse(params.linkURL);
        const source = new URL(rendererUrl);
        const local = target?.protocol === source.protocol && target.host === source.host;
        const location = (local ? fileLinkLocation(target.hash) : undefined) ?? params.linkURL;
        items.push({ label: 'Copy Link Location', click: () => copyText(location) });
    }

    const { canUndo, canRedo, canCut, canCopy, canPaste, canSelectAll } = params.editFlags;

    if (params.isEditable) {
        if (items.length > 0) {
            items.push({ type: 'separator' });
        }

        items.push(
            { role: 'undo', enabled: canUndo },
            { role: 'redo', enabled: canRedo },
            { type: 'separator' },
            { role: 'cut', enabled: canCut },
            { role: 'copy', enabled: canCopy },
            { role: 'paste', enabled: canPaste },
            { role: 'selectAll', enabled: canSelectAll },
        );
    } else if (canCopy) {
        items.push({ role: 'copy' });
    }

    return items;
}
