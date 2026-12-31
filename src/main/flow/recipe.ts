import { basename } from 'node:path';
import { AppError } from '../errors';
import type { GenerateRequest } from '../providers/types';
import { clickBox, evaluate, sleep, type FlowTab, typeIntoBox } from './driver';
import { clickButtonByLabel, findAssetByLabel, findAssetSearchBox, findButton } from './page-scripts';
import { findMenuOption, findMenuTrigger, findTextChoice, findVisibleChoice, readFileInputs, readNearbyControls, readPage, readPageSummary, selectPromptText } from './page-scripts';

const CONTROL_AVOID = String.raw`generate|submit|send|upload|add|project|scene|cancel|close|menu|editor|learn|help|welcome|what.s new`;
const MODE_TRIGGER = String.raw`model|veo|nano banana|imagen|generation type|generation mode|video.?camera|videocam|movie|play_arrow|^\s*(?:image|video)\b`;
const VIDEO_SUBMODE_TRIGGER = String.raw`model|veo|nano banana|imagen|generation type|generation mode|^\s*(?:video|ingredients?|frames?)\b`;
const IMAGE_MODE_OPTION = String.raw`generate\s*image|create\s*image|tạo\s*(?:ảnh|hình)|^image$|^ảnh$|^hình ảnh$`;
const VIDEO_MODE_OPTION = String.raw`^\s*(?:video|create\s*video|generate\s*video|tạo\s*video)\s*$`;
const VIDEO_MODE_ICON = String.raw`^\s*videos?\s+(?:videocam|video_camera|movie)\s*$|^\s*videos?\s*$`;

/** Selects the Flow mode and generation options before the prompt is entered. */
export async function prepareFlowPage(tab: FlowTab, req: GenerateRequest, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let imageModeSelected = false;
  let videoModeSelected = false;
  if (req.media === 'image') {
    await evaluate(tab.cdp, clickButtonByLabel, String.raw`right_panel_close`, '', null);
    await sleep(350, signal);
    const beforeEditor = await evaluate(tab.cdp, readPage);
    const imageEditor = await evaluate(tab.cdp, findButton, String.raw`^chỉnh sửa hình ảnh$|^edit image$`, '', null);
    if (imageEditor) {
      await clickBox(tab.cdp, imageEditor);
      await sleep(500, signal);
      const afterEditor = await evaluate(tab.cdp, readPage);
      if (afterEditor.href !== beforeEditor.href) imageModeSelected = true;
    }
  }
  if (req.media === 'video') {
    const page = await evaluate(tab.cdp, readPage);
    const near = page.prompt ? { x: page.prompt.x + page.prompt.w / 2, y: page.prompt.y + page.prompt.h / 2 } : null;
    // The current Flow UI exposes its video switch as a Videos/videocam button inside Media filters.
    // That control is intentionally excluded from the generic menu finder, so target the icon directly first.
    const videoIcon = await evaluate(tab.cdp, findButton, VIDEO_MODE_ICON, CONTROL_AVOID, near);
    if (videoIcon) {
      await clickBox(tab.cdp, videoIcon);
      await sleep(350, signal);
    } else {
      // Flow may stay in Image mode after the previous job. Require a mode switch before prompt entry.
      await chooseOption(tab, VIDEO_MODE_OPTION, MODE_TRIGGER, near, 'chế độ Video', signal);
    }
    videoModeSelected = true;
  }
  let near = await promptAnchor(tab);
  const promptPage = await evaluate(tab.cdp, readPage);
  if (!promptPage.prompt) throw new AppError('unknown', 'Không tìm thấy ô prompt trên Flow khi mở bộ điều khiển tạo');
  await clickBox(tab.cdp, promptPage.prompt);
  await sleep(350, signal);
  near = await promptAnchor(tab);

  const imageShortcut = req.media === 'image' && !imageModeSelected
    ? await evaluate(tab.cdp, findButton, String.raw`create a few variations of an image|tạo một vài phiên bản của một hình ảnh`, '', near)
    : null;
  if (imageShortcut) {
    await clickBox(tab.cdp, imageShortcut);
    await sleep(350, signal);
    near = await promptAnchor(tab);
  }
  imageModeSelected ||= Boolean(imageShortcut);
  if (req.media === 'image' && !imageModeSelected) {
    const imageModel = await evaluate(tab.cdp, findButton, String.raw`nano banana`, '', near);
    imageModeSelected = Boolean(imageModel);
  }
  if (req.media === 'image' && !imageModeSelected) {
    const beforeEditor = await evaluate(tab.cdp, readPage);
    const imageEditor = await evaluate(tab.cdp, findButton, String.raw`^chỉnh sửa hình ảnh$|^edit image$`, '', near);
    if (imageEditor) {
      await clickBox(tab.cdp, imageEditor);
      await sleep(500, signal);
      const afterEditor = await evaluate(tab.cdp, readPage);
      if (afterEditor.href !== beforeEditor.href) imageModeSelected = true;
      near = await promptAnchor(tab);
    }
  }
  if (req.media === 'image' && !imageModeSelected) {
    await chooseOption(
      tab,
      IMAGE_MODE_OPTION,
      MODE_TRIGGER,
      near,
      'chế độ Image',
      signal,
      true,
    );
    imageModeSelected = true;
    near = await promptAnchor(tab);
  }

  if (req.model?.trim()) {
    await chooseOption(
      tab,
      new RegExp(escapeRegex(req.model.trim()), 'i'),
      String.raw`model|veo|nano banana|imagen`,
      near,
      `model “${req.model.trim()}”`,
      signal,
    );
    near = await promptAnchor(tab);
  }

  if (!imageModeSelected && !videoModeSelected) {
    await chooseOption(
      tab,
      req.media === 'image' ? String.raw`^\s*(?:image|create image|generate image|ảnh)(?:\s|$)` : String.raw`^\s*(?:video|create video|generate video)(?:\s|$)`,
      MODE_TRIGGER,
      near,
      req.media === 'image' ? 'chế độ Image' : 'chế độ Video',
      signal,
      true,
    );
  }

  near = await promptAnchor(tab);
  if (!imageModeSelected) {
    await chooseOption(
      tab,
      aspectOption(req.aspectRatio),
      String.raw`aspect|ratio|landscape|portrait|square|16\s*:\s*9|9\s*:\s*16|1\s*:\s*1`,
      near,
      `tỷ lệ ${req.aspectRatio}`,
      signal,
      true,
    );
  }

  if (req.media === 'video' && req.durationSec !== undefined) {
    near = await promptAnchor(tab);
    await chooseOption(
      tab,
      new RegExp(String.raw`\b${req.durationSec}\s*(?:s|sec(?:ond)?s?)?\b`, 'i'),
      String.raw`duration|length|\b\d+\s*(?:s|sec(?:ond)?s?)\b`,
      near,
      `độ dài ${req.durationSec} giây`,
      signal,
      true,
    );
  }

  const ingredients = req.referenceImages ?? [];
  if (req.media === 'video' && (ingredients.length > 0 || req.startFrameImage)) {
    near = await promptAnchor(tab);
    if (ingredients.length > 0) {
      await chooseOption(tab, String.raw`^\s*ingredients?\b`, VIDEO_SUBMODE_TRIGGER, near, 'video ingredients', signal, true);
      await uploadImages(tab, ingredients, 'ingredients', near, signal, req.referenceImageLabels);
    }
    if (req.startFrameImage) {
      near = await promptAnchor(tab);
      await chooseOption(tab, String.raw`^\s*frames?\b`, VIDEO_SUBMODE_TRIGGER, near, 'video frames', signal, true);
      await uploadImages(tab, [req.startFrameImage], 'start frame', near, signal);
    }
  } else if (ingredients.length > 0) {
    await uploadImages(tab, ingredients, 'ingredients', near, signal, req.referenceImageLabels);
  }
}

async function promptAnchor(tab: FlowTab): Promise<{ x: number; y: number }> {
  const page = await evaluate(tab.cdp, readPage);
  if (!page.prompt) {
    const rightsButton = await evaluate(tab.cdp, findButton, String.raw`i agree`, '', null);
    if (rightsButton) {
      tab.reveal();
      throw new AppError(
        'unknown',
        'Google Flow đang chờ xác nhận quyền sử dụng ảnh tải lên. Hãy kiểm tra nội dung trong cửa sổ Flow và xác nhận thủ công để tiếp tục.',
      );
    }
    throw new AppError('unknown', 'Không tìm thấy ô prompt trên Flow khi thiết lập chế độ tạo');
  }
  return { x: page.prompt.x + page.prompt.w / 2, y: page.prompt.y + page.prompt.h / 2 };
}

async function chooseOption(
  tab: FlowTab,
  optionPattern: string | RegExp,
  triggerPattern: string,
  near: { x: number; y: number } | null,
  description: string,
  signal: AbortSignal,
  optional = false,
  avoidPattern = CONTROL_AVOID,
): Promise<void> {
  const pattern = optionPattern instanceof RegExp ? optionPattern.source : optionPattern;
  let option = await evaluate(tab.cdp, findMenuOption, pattern);
  if (!option) {
    const trigger = await evaluate(tab.cdp, findMenuTrigger, triggerPattern, avoidPattern, near);
    if (!trigger) {
      if (optional) return;
      const controls = await evaluate(tab.cdp, readNearbyControls, near);
      throw new AppError('unknown', `Không tìm thấy điều khiển Flow để chọn ${description}; gần prompt có: ${controls.join(' | ') || '(không đọc được control)'}`);
    }
    if (new RegExp(pattern, 'i').test(trigger.label)) {
      if (trigger.popup) return;
      // Direct mode buttons (for example the video icon) need a click even when their label is the target.
      await clickBox(tab.cdp, trigger);
      await sleep(250, signal);
      return;
    }
    await clickBox(tab.cdp, trigger);
    const triggerCenter = { x: trigger.x + trigger.w / 2, y: trigger.y + trigger.h / 2 };
    option = await waitFor(
      async () => {
        const found = (await evaluate(tab.cdp, findMenuOption, pattern)) ??
          (await evaluate(tab.cdp, findVisibleChoice, pattern, triggerCenter, trigger)) ??
          (await evaluate(tab.cdp, findTextChoice, pattern, triggerCenter, trigger));
        return found ?? null;
      },
      8_000,
      signal,
      async () => {
        const controls = (await evaluate(tab.cdp, readNearbyControls, triggerCenter).catch(() => [])).join(" | ");
        return new AppError("unknown", `Flow did not open ${description} after clicking ${trigger.label}; controls now: ${controls}`);
      },
    );
  }
  await clickBox(tab.cdp, option);
  await sleep(250, signal);
}

async function waitFor<T>(check: () => Promise<T | null>, timeoutMs: number, signal: AbortSignal, onTimeout: () => Error | Promise<Error>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw await onTimeout();
    await sleep(500, signal);
  }
}

function aspectOption(ratio: GenerateRequest['aspectRatio']): string {
  switch (ratio) {
    case '16:9': return String.raw`16\s*:\s*9|landscape|widescreen|horizontal`;
    case '9:16': return String.raw`9\s*:\s*16|portrait|vertical`;
    case '1:1': return String.raw`1\s*:\s*1|square`;
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function uploadImages(
  tab: FlowTab,
  paths: string[],
  purpose: 'ingredients' | 'start frame',
  near: { x: number; y: number },
  signal: AbortSignal,
  referenceLabels: string[] = [],
): Promise<void> {
  signal.throwIfAborted();
  const labels = paths.map((path, index) => referenceLabels[index]?.trim() || basename(path).replace(/\.[^.]+$/, ''));
  let uploadPaths = paths;
  let inputs = await evaluate(tab.cdp, readFileInputs);
  const chooserState: { current: { backendNodeId?: number; mode?: string } | null } = { current: null };
  let intercepting = false;
  const offChooser = tab.cdp.onEvent((method, params) => {
    if (method === 'Page.fileChooserOpened') {
      chooserState.current = {
        backendNodeId: typeof params.backendNodeId === 'number' ? params.backendNodeId : undefined,
        mode: typeof params.mode === 'string' ? params.mode : undefined,
      };
    }
  });
  const enableIntercept = async () => {
    if (intercepting) return;
    await tab.cdp.send('Page.enable').catch(() => {});
    await tab.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
    intercepting = true;
  };
  const findPiercedFileInput = async (): Promise<number | null> => {
    const root = await tab.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true }).catch(() => null);
    if (!root) return null;
    const nodes = await tab.cdp.send<{ nodeIds: number[] }>('DOM.querySelectorAll', {
      nodeId: root.root.nodeId,
      selector: 'input[type="file"]',
    }).catch(() => null);
    return nodes?.nodeIds?.[0] ?? null;
  };
  const waitForPicker = async (timeoutMs: number): Promise<'chooser' | 'dom'> => {
    let clickedModalUpload = false;
    let clickedAt = Date.now();
    return waitFor(
      async () => {
        if (chooserState.current?.backendNodeId) return 'chooser';
        const found = await evaluate(tab.cdp, readFileInputs);
        inputs = found;
        // Allow the chooser event for the clicked control to arrive before using hidden inputs.
        if (Date.now() - clickedAt < 750) return null;
        if (!clickedModalUpload) {
          const modalBtn = await evaluate(
            tab.cdp,
            findMenuOption,
            String.raw`upload\s*from|browse|choose\s*file|select\s*file|from\s*(?:your\s*)?(?:computer|device)|tải\s*lên\s*từ|chọn\s*(?:tệp|ảnh)|tải\s*(?:tệp|ảnh)`,
          );
          if (modalBtn) {
            clickedModalUpload = true;
            await clickBox(tab.cdp, modalBtn);
            clickedAt = Date.now();
            return null;
          }
        }
        return found.some(acceptsImage) ? 'dom' : null;
      },
      timeoutMs,
      signal,
      () => new AppError(
        'unknown',
        `Flow không tạo ô chọn file ảnh; chooser=${JSON.stringify(chooserState.current)}; inputCount=${inputs.length}`,
      ),
    ).catch(async (err) => {
      const summary = await evaluate(tab.cdp, readPageSummary).catch(() => null);
      const detail = summary ? `; url=${summary.href}; controls=${summary.controls.join(' | ')}` : '';
      throw new AppError('unknown', `${(err as Error).message}${detail}`);
    });
  };
  const commitToPrompt = async () => {
    const visibleAddToPrompt = await evaluate(tab.cdp, findButton, String.raw`add to prompt`, '', null);
    if (!visibleAddToPrompt) {
      const page = await evaluate(tab.cdp, readPage);
      if (page.prompt && await evaluate(tab.cdp, selectPromptText, page.prompt).catch(() => null)) return;
    }
    let promptAlreadyReady = false;
    const addToPrompt = visibleAddToPrompt ?? await waitFor(
      async () => {
        const button = await evaluate(tab.cdp, findButton, String.raw`add to prompt`, '', null);
        if (button) return button;
        const page = await evaluate(tab.cdp, readPage);
        if (!page.prompt) return null;
        const promptBox = await evaluate(tab.cdp, selectPromptText, page.prompt).catch(() => null);
        if (!promptBox) return null;
        promptAlreadyReady = true;
        return promptBox;
      },
      8_000,
      signal,
      () => new AppError('unknown', 'Flow không hiển thị nút thêm ảnh đã upload vào prompt'),
    );
    if (promptAlreadyReady) return;
    await clickBox(tab.cdp, addToPrompt);
    await sleep(350, signal);
    const state = await waitFor(
      async () => {
        const page = await evaluate(tab.cdp, readPage);
        if (page.prompt) return { kind: 'prompt' as const, prompt: page.prompt };
        const rightsButton = await evaluate(tab.cdp, findButton, String.raw`i agree`, '', null);
        return rightsButton ? { kind: 'rights' as const, button: rightsButton } : null;
      },
      6_000,
      signal,
      () => new AppError('unknown', 'Flow did not return to the prompt after adding reference images'),
    );
    if (state.kind === 'rights') {
      tab.reveal();
      throw new AppError(
        'unknown',
        'Google Flow đang chờ xác nhận quyền sử dụng ảnh tải lên. Hãy kiểm tra nội dung trong cửa sổ Flow và xác nhận thủ công để tiếp tục.',
      );
    }
  };

  try {
    if (purpose === 'start frame') {
      await enableIntercept();
      const addFrame = await evaluate(tab.cdp, findMenuTrigger, String.raw`add\s*start\s*frame|start\s*frame|first\s*frame`, CONTROL_AVOID.replace('|add', ''), near);
      const direct = addFrame ?? (await evaluate(tab.cdp, findMenuOption, String.raw`add\s*start\s*frame|start\s*frame|first\s*frame`));
      if (!direct) throw new AppError('unknown', 'Không tìm thấy ô thêm khung hình đầu trên Flow');
      await clickBox(tab.cdp, direct);
      await waitForPicker(6_000);
    } else {
      await enableIntercept();
      const pickerOpenAtStart = await evaluate(tab.cdp, findButton, String.raw`add to prompt|upload media`, '', null);
      const add = await evaluate(tab.cdp, findButton, String.raw`add ingredients to the prompt box|add`, String.raw`generate|submit|send|project|scene|collection|new chat|create tool`, near);
      if (!add && !pickerOpenAtStart) throw new AppError('unknown', 'Flow did not show the Add ingredients control');
      if (!pickerOpenAtStart && add) {
        const inputsBeforeAdd = JSON.stringify(inputs);
        await clickBox(tab.cdp, add);
        await sleep(300, signal);
        const pickerOpen = await evaluate(tab.cdp, findButton, String.raw`add to prompt|upload media`, '', null);
        const inputsAfterAdd = await evaluate(tab.cdp, readFileInputs);
        const inputListChanged = JSON.stringify(inputsAfterAdd) !== inputsBeforeAdd;
        if (!chooserState.current?.backendNodeId && !inputListChanged && (await findPiercedFileInput()) === null && !pickerOpen) {
          // In Flow current composer the first click expands the prompt card; the second opens Add ingredients.
          const expandedNear = await promptAnchor(tab);
          const expandedAdd = await evaluate(tab.cdp, findButton, String.raw`add ingredients to the prompt box|add`,
            String.raw`generate|submit|send|project|scene|collection|new chat|create tool`, expandedNear);
          if (expandedAdd) {
            await clickBox(tab.cdp, expandedAdd);
            await sleep(300, signal);
          }
        }
      }
      if (purpose === 'ingredients') {
        const selectedAssets = await selectExistingAssets(tab, labels, near, signal);
        uploadPaths = paths.filter((_, index) => !selectedAssets.has(index));
        if (uploadPaths.length === 0) {
          await commitToPrompt();
          return;
        }
      }
      if (!chooserState.current?.backendNodeId) {
        const addCenter = add ? { x: add.x + add.w / 2, y: add.y + add.h / 2 } : (near ?? { x: 0, y: 0 });
        const addBox = add ?? { x: -10_000, y: -10_000, w: 0, h: 0 };
        const upload = await waitFor(
          async () => {
            const specific = String.raw`upload\s*(?:media|image|file)|tải\s*(?:nội dung nghe nhìn|ảnh|tệp|phương tiện)\s*lên`;
            const direct = await evaluate(tab.cdp, findButton, specific, '', near);
            const visible = await evaluate(tab.cdp, findVisibleChoice, specific, addCenter, addBox);
            const text = await evaluate(tab.cdp, findTextChoice, specific, addCenter, addBox);
            const nearComposer = (box: { x: number; y: number; w: number; h: number } | null) =>
              box !== null && Math.hypot(box.x + box.w / 2 - addCenter.x, box.y + box.h / 2 - addCenter.y) < 600;
            const found = direct ??
              (await evaluate(tab.cdp, findMenuOption, specific)) ??
              (nearComposer(visible) ? visible : null) ??
              (nearComposer(text) ? text : null);
            return found;
          },
          5_000,
          signal,
          async () => {
            const controls = (await evaluate(tab.cdp, readNearbyControls, addCenter).catch(() => [])).join(' | ');
            return new AppError('unknown', `Flow did not open the reference image upload menu; controls now: ${controls || '(none)'}`);
          },
        );
        await clickBox(tab.cdp, upload);
        await waitForPicker(6_000);
      }
    }

    if (chooserState.current?.backendNodeId) {
      // Reference ingredients are a batch even when Flow's hidden chooser reports selectSingle.
      // CDP can assign the whole file list; slicing here silently dropped every character after the first.
      const files = purpose === 'ingredients' || chooserState.current.mode === 'selectMultiple' ? uploadPaths : uploadPaths.slice(0, 1);
      try {
        await tab.cdp.send('DOM.setFileInputFiles', { backendNodeId: chooserState.current.backendNodeId, files });
      } catch (err) {
        throw new AppError('bad_request', `Flow không nhận được ảnh ${files.join(', ')}: ${(err as Error).message}`);
      }
      await sleep(1_000, signal);
      await commitToPrompt();
      return;
    }

    const root = await tab.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true });
    const nodes = await tab.cdp.send<{ nodeIds: number[] }>('DOM.querySelectorAll', {
      nodeId: root.root.nodeId,
      selector: 'input[type="file"]',
    });
    if (nodes.nodeIds.length === 0) throw new AppError('unknown', 'Không tìm thấy ô chọn file ảnh trong Flow');
    const index = chooseFileInput(inputs, purpose);
    const input = inputs.find((candidate) => candidate.index === index);
    const nodeId = nodes.nodeIds[index];
    if (nodeId === undefined) {
      throw new AppError(
        'unknown',
        `Flow có ${inputs.length} ô file trong trang nhưng ${nodes.nodeIds.length} node CDP; không thể chọn đúng ô upload ${purpose}`,
      );
    }
    const batches = input?.multiple ? [uploadPaths] : uploadPaths.map((path) => [path]);
    for (const batch of batches) {
      signal.throwIfAborted();
      try {
        await tab.cdp.send('DOM.setFileInputFiles', { nodeId, files: batch });
      } catch (err) {
        throw new AppError('bad_request', `Flow không nhận được ảnh ${batch.join(', ')}: ${(err as Error).message}`);
      }
      // Allow Flow's file chooser event and upload request to settle before another file is assigned.
      await sleep(1_000, signal);
    }
    await commitToPrompt();
  } finally {
    offChooser();
    if (intercepting) await tab.cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}

async function selectExistingAssets(
  tab: FlowTab,
  labels: string[],
  near: { x: number; y: number },
  signal: AbortSignal,
): Promise<Set<number>> {
  const selected = new Set<number>();
  const assetsTab = await evaluate(tab.cdp, findButton, String.raw`^\s*assets?\s*$|asset\s*library`, '', near);
  if (assetsTab) {
    await clickBox(tab.cdp, assetsTab);
    await sleep(300, signal);
  }

  for (const [index, label] of labels.entries()) {
    signal.throwIfAborted();
    const search = await evaluate(tab.cdp, findAssetSearchBox, near).catch(() => null);
    if (!search) break;
    await typeIntoBox(tab.cdp, search, label);
    await sleep(450, signal);
    const asset = await evaluate(tab.cdp, findAssetByLabel, label).catch(() => null);
    if (asset) {
      await clickBox(tab.cdp, asset);
      selected.add(index);
      await sleep(250, signal);
    }
  }
  return selected;
}

function acceptsImage({ accept }: { accept: string }): boolean {
  return !accept.trim() || accept.split(',').some(value =>
    /^(?:image\/.+|\*|\*\/\*|\.(?:jpe?g|png|webp|avif|gif|heic|heif|bmp))$/i.test(value.trim()));
}

function chooseFileInput(inputs: Awaited<ReturnType<typeof readFileInputs>>, purpose: 'ingredients' | 'start frame'): number {
  const imageInputs = inputs.filter(acceptsImage);
  if (imageInputs.length === 0) throw new AppError('unknown', `Flow không có ô upload ảnh cho ${purpose}`);

  const exactPattern = purpose === 'start frame' ? /start\s*frame|first\s*frame/i : /ingredient|reference/i;
  const exactMatches = imageInputs.filter((input) => exactPattern.test(input.context));
  if (exactMatches.length === 1) return exactMatches[0].index;

  // Flow commonly keeps separate hidden pickers for multi-image ingredients and one start frame.
  // Use the picker's multiplicity before considering DOM order, which can change between composer modes.
  const wantsMultiple = purpose === 'ingredients';
  if (exactMatches.length > 1) {
    const exactMultiplicityMatches = exactMatches.filter((input) => input.multiple === wantsMultiple);
    if (exactMultiplicityMatches.length === 1) return exactMultiplicityMatches[0].index;
    throw new AppError(
      'unknown',
      `Flow có nhiều ô upload ${purpose} giống nhau (${exactMatches.length} ô); bỏ qua để tránh gắn nhầm file`,
    );
  }
  const multiplicityMatches = imageInputs.filter((input) => input.multiple === wantsMultiple);
  if (multiplicityMatches.length === 1) return multiplicityMatches[0].index;
  if (imageInputs.length === 1) return imageInputs[0].index;
  if (multiplicityMatches.length > 1) {
    throw new AppError(
      'unknown',
      `Flow có nhiều ô upload ${purpose} giống nhau (${multiplicityMatches.length} ô); bỏ qua để tránh gắn nhầm file`,
    );
  }
  throw new AppError(
    'unknown',
    `Flow có nhiều ô upload ảnh nhưng không xác định được ô cho ${purpose}; bỏ qua để tránh gắn nhầm file`,
  );
}
