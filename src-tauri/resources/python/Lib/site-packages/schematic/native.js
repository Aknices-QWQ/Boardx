const a = __CLI__.args;
const identity = { projectId: a.projectId, schematicName: a.schematic, pageName: a.page };
const check = result => {
    if (result && result.ok === false) throw new Error(JSON.stringify(result.error));
    if (result && result.ok === true && Object.hasOwn(result, 'value')) return result.value;
    return result;
};
const readyCanvas = async () => {
    const tab = await eda.dmt_EditorControl.openDocument(a.pageUuid);
    if (!tab || !(await eda.dmt_EditorControl.activateDocument(tab)) ||
        !(await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000))) {
        throw Error('目标原理图图页未就绪');
    }
    check(await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:60000}));
};

switch (a.action) {
    case 'current':
        return await eda.dmt_Project.getCurrentProjectInfo();
    case 'project': {
        let project = await eda.dmt_Project.getCurrentProjectInfo();
        const projectId = a.projectId;
        if (project?.uuid && project.uuid !== projectId) throw Error('当前会话的工程与指定路径不匹配');
        if (!project?.uuid && await eda.dmt_Project.getReadyState(projectId) === 'notLoaded') {
            throw Error('工程未加载；请先在嘉立创 EDA 桌面客户端打开工程，再运行 SDK');
        }
        const ready = await eda.dmt_Project.waitForReady(projectId, 60000);
        if (ready === false) throw Error('工程树未就绪');
        if (!project?.uuid) {
            const brief = await eda.dmt_Project.getProjectInfo(projectId);
            if (!brief) throw Error('未能从工程 UUID 回读工程信息: ' + projectId);
            project = {...brief, uuid:projectId};
        }
        const persisted = await eda.sch_SourceDocument.waitForPersistReady({projectId});
        if (persisted?.ok === false) throw Error(JSON.stringify(persisted.error));
        const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
        const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
        if (!Array.isArray(schematics) || !Array.isArray(pages)) throw Error('当前会话没有可读的原理图工程树');
        return {project:{uuid:projectId,name:project.name ?? project.friendlyName}, schematics, pages,
            persisted:persisted?.value ?? persisted};
    }
    case 'create_project': {
        const created = await eda.dmt_Project.createProject(a.name, a.projectName,
            undefined, undefined, a.description ?? '', undefined, 'eprj3');
        if (!created) throw Error('嘉立创 EDA 未创建工程');
        const opened = await eda.dmt_Project.openProject(created);
        if (!opened || !(await eda.dmt_Project.waitForReady(created, 60000))) throw Error('新工程未就绪');
        let schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
        let page = schematics?.flatMap(schematic => schematic.page ?? [])[0];
        if (!page) {
            const schematic = await eda.dmt_Schematic.createSchematic();
            if (!schematic || !(await eda.dmt_Project.waitForReady(created, 60000))) throw Error('新原理图未就绪');
            page = (await eda.dmt_Schematic.getSchematicInfo(schematic))?.page?.[0];
        }
        const tab = page && await eda.dmt_EditorControl.openDocument(page.uuid);
        if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000))) throw Error('新图页未就绪');
        const project = await eda.dmt_Project.getProjectInfo(created);
        const folders = await eda.sys_FileSystem.getProjectsPaths();
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:created}));
        return {id:created, name:project?.name ?? project?.friendlyName ?? a.projectName,
                friendlyName:project?.friendlyName ?? a.name, folders};
    }
    case 'resolve': {
        const result = check(await eda.lib_Device.getByLcscIds(a.lcsc, undefined, false));
        const device = Array.isArray(result) ? result[0] : result;
        if (!device?.uuid || !device.libraryUuid || !device.name) throw Error('器件编号未返回完整库信息: ' + a.lcsc);
        const geometry = device.symbol?.uuid
            ? await eda.lib_Symbol.getGeometry(device.symbol.uuid, device.symbol.libraryUuid ?? device.libraryUuid)
            : undefined;
        return {uuid: device.uuid, libraryUuid: device.libraryUuid, name: device.name,
            supplierPart: device.otherProperty?.['Supplier Part'], designator: device.otherProperty?.Designator,
            symbol: device.symbol, footprint: device.footprint, properties: device.otherProperty, geometry};
    }
    case 'get':
        return check(await eda.sch_SourcePrimitiveComponent.get({...identity, primitiveId: a.primitiveId}));
    case 'add': {
        const device = check(await eda.lib_Device.getByLcscIds(a.lcsc, undefined, false));
        if (!device?.libraryUuid || !device?.name) throw Error('器件解析失败: ' + a.lcsc);
        const added = check(await eda.sch_SourcePrimitiveComponent.add({...identity, libraryUuid: device.libraryUuid,
            name: device.name, x: a.x, y: a.y, designator: a.designator, rotation: a.rotation ?? 0,
            mirror: a.mirror ?? false, properties: a.properties}));
        const where = {...identity, primitiveId:added.primitiveId};
        try {
            if (a.stableId) {
                const component = check(await eda.sch_SourcePrimitiveComponent.get(where));
                const reserved = new Set(['Symbol','SymbolName','Device','DeviceName','Devices','Footprint',
                    'FootprintName','Footprints','Unique ID']);
                const properties = Object.fromEntries(Object.entries(component.properties ?? {})
                    .filter(([key]) => !reserved.has(key)));
                properties['Schematic SDK ID'] = a.stableId;
                check(await eda.sch_SourcePrimitiveComponent.update({...where, properties}));
                const readback = check(await eda.sch_SourcePrimitiveComponent.get(where));
                if (readback.properties?.['Schematic SDK ID'] !== a.stableId) throw Error('新增器件的身份标记未写入');
            }
            const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
            return {added, persisted};
        } catch (error) {
            try {
                check(await eda.sch_SourcePrimitiveComponent.remove({...where, withWires:false}));
                check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
            } catch (rollbackError) {
                throw Error(JSON.stringify({message:String(error), primitiveId:added.primitiveId,
                    rollbackError:String(rollbackError)}));
            }
            throw error;
        }
    }
    case 'update': {
        const componentIdentity = {...identity, primitiveId:a.primitiveId};
        const before = check(await eda.sch_SourcePrimitiveComponent.get(componentIdentity));
        if (a.expectedRef !== undefined && before.designator !== a.expectedRef) {
            throw Error(`位号冲突：期望 ${a.expectedRef}，实际 ${before.designator}`);
        }
        const result = check(await eda.sch_SourcePrimitiveComponent.update({...componentIdentity,
            ...(a.designator === undefined ? {} : {designator:a.designator}),
            ...(a.x === undefined ? {} : {x:a.x}), ...(a.y === undefined ? {} : {y:a.y}),
            ...(a.rotation === undefined ? {} : {rotation:a.rotation}),
            ...(a.mirror === undefined ? {} : {mirror:a.mirror})}));
        const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return {result, persisted};
    }
    case 'remove': {
        const removed = check(await eda.sch_SourcePrimitiveComponent.remove({
            projectId:a.projectId, schematicName:a.schematic, pageName:a.page,
            primitiveId:a.primitiveId, withWires:false}));
        const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return {removed, persisted};
    }
    case 'update_many': {
        const originals = [];
        try {
            for (const item of a.changes) {
                const where = {projectId:a.projectId, schematicName:item.schematic,
                    pageName:item.page, primitiveId:item.primitiveId};
                const before = check(await eda.sch_SourcePrimitiveComponent.get(where));
                if (item.expectedRef !== undefined && before.designator !== item.expectedRef) {
                    throw Error(`外部修改冲突: ${item.identity} 期望 ${item.expectedRef}，当前 ${before.designator}`);
                }
                originals.push({where, before});
            }
            for (const item of a.changes) {
                const where = {projectId:a.projectId, schematicName:item.schematic,
                    pageName:item.page, primitiveId:item.primitiveId};
                check(await eda.sch_SourcePrimitiveComponent.update({...where,
                    ...(item.x === undefined ? {} : {x:item.x}),
                    ...(item.y === undefined ? {} : {y:item.y}),
                    ...(item.rotation === undefined ? {} : {rotation:item.rotation}),
                    ...(item.mirror === undefined ? {} : {mirror:item.mirror})}));
            }
            const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
            return {updated:a.changes.length, persisted};
        } catch (error) {
            const failures = [];
            for (const original of originals) {
                try {
                    check(await eda.sch_SourcePrimitiveComponent.update({...original.where,
                        x:original.before.x, y:original.before.y, rotation:original.before.rotation,
                        mirror:original.before.mirror}));
                } catch (rollbackError) {
                    failures.push({primitiveId:original.where.primitiveId, error:String(rollbackError)});
                }
            }
            if (failures.length) throw Error(JSON.stringify({message:String(error), rollbackFailures:failures}));
            await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}).catch(() => undefined);
            throw error;
        }
    }
    case 'get_many': {
        const values = [];
        for (const page of a.pages) {
            for (let start=0; start<page.ids.length; start+=25) {
                for (const primitiveId of page.ids.slice(start, start+25)) {
                    const identity = {projectId:a.projectId, schematicName:page.schematic,
                        pageName:page.page, primitiveId};
                    const value = check(await eda.sch_SourcePrimitiveComponent.get(identity));
                    value.pinGeometry = check(await eda.sch_SourcePin.getGeometry(identity));
                    values.push({scope:page.scope, value});
                }
            }
        }
        return values;
    }
    case 'wire': {
        const result = check(await eda.sch_SourcePrimitiveWire.add({
            projectId:a.projectId, schematicName:a.schematic, pageName:a.page,
            line:a.line, ...(a.net ? {net:a.net} : {})}));
        const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return {wire:result, persisted};
    }
    case 'pin_no_connect': {
        const result = check(await eda.sch_SourcePin.setNoConnect({...identity,
            primitiveId:a.primitiveId, pinId:a.pinId, noConnect:a.noConnect}));
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return result;
    }
    case 'text': {
        const result = check(await eda.sch_SourcePrimitiveText.add({...identity,
            text:a.text, x:a.x, y:a.y, rotation:a.rotation}));
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return result;
    }
    case 'net_flag': {
        const result = check(await eda.sch_SourcePrimitiveComponent.addNetFlag({...identity,
            type:a.type, net:a.net, x:a.x, y:a.y, rotation:a.rotation}));
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        const where = {...identity, primitiveId:result.primitiveId};
        const pins = check(await eda.sch_SourcePin.getGeometry(where));
        return {...result, pins};
    }
    case 'net_label': {
        const result = check(await eda.sch_SourcePrimitiveAttribute.addNetLabel({...identity,
            net:a.net, x:a.x, y:a.y, rotation:a.rotation, mirror:a.mirror ?? false}));
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return result;
    }
    case 'rectangle': {
        const result = check(await eda.sch_SourcePrimitiveRectangle.add({...identity,
            x:a.x, y:a.y, width:a.width, height:a.height, rotation:a.rotation ?? 0}));
        check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
        return result;
    }
    case 'netlist': {
        await readyCanvas();
        const source = await eda.sch_Netlist.getNetlist('JLCEDA');
        if (!source) throw Error('嘉立创 EDA 未返回网表');
        return typeof source === 'string' ? JSON.parse(source) : source;
    }
    case 'validate': {
        await readyCanvas();
        return await eda.sch_Drc.check(true, false, true);
    }
    case 'highlight_nets': {
        await readyCanvas();
        return eda.sch_SelectControl.doCrossProbeSelect(undefined, undefined, a.nets, true, a.select);
    }
    case 'rename': {
        const changes = a.changes;
        const moves = a.moves ?? [];
        const pose = ['x', 'y', 'rotation', 'mirror'];
        const whereFor = item => ({projectId:a.projectId, schematicName:item.schematic,
            pageName:item.page, primitiveId:item.primitiveId});
        const matches = (actual, expected, fields) => fields.every(key =>
            expected[key] === undefined || actual[key] === expected[key]);
        const getCurrent = async item => {
            const current = check(await eda.sch_SourcePrimitiveComponent.get(whereFor(item)));
            if (item.uniqueId && current.properties?.['Unique ID'] !== item.uniqueId) {
                throw Error(`事务器件身份已变化: ${item.identity}`);
            }
            return current;
        };
        const pageKey = item => item.scope;
        const grouped = new Map();
        for (const item of changes) {
            if (!grouped.has(pageKey(item))) grouped.set(pageKey(item), []);
            grouped.get(pageKey(item)).push(item);
        }
        for (const group of grouped.values()) {
            const refs = group.map(item => item.expected.toUpperCase());
            const targets = group.map(item => item.designator.toUpperCase());
            if (new Set(refs).size !== refs.length || new Set(targets).size !== targets.length) throw Error('位号计划包含重复对象或目标位号');
        }
        const originals = [];
        const originalMoves = [];
        for (const item of changes) {
            const where = whereFor(item);
            const current = await getCurrent(item);
            const ref = current.designator ?? current.ref;
            if (!ref || ref !== item.expected) throw Error(`外部修改冲突: ${item.identity} 期望 ${item.expected}，当前 ${ref}`);
            originals.push({where, designator:ref});
        }
        for (const item of moves) {
            const where = whereFor(item);
            const current = await getCurrent(item);
            if (current.designator !== item.expectedRef || !matches(current, item.before, pose)) {
                throw Error(`布局对象已被外部修改: ${item.identity} 期望 ${item.expectedRef}，当前 ${current.designator}`);
            }
            originalMoves.push({where, x:current.x, y:current.y, rotation:current.rotation, mirror:current.mirror});
        }
        for (const group of grouped.values()) {
            const refs = group.map(item => item.expected.toUpperCase());
            const targets = group.map(item => item.designator.toUpperCase());
            const occupied = new Set(a.currentRefs[pageKey(group[0])].map(ref => ref.toUpperCase()));
            for (const ref of refs) occupied.delete(ref);
            for (const target of targets) if (occupied.has(target)) throw Error('目标位号冲突: ' + target);
        }
        let temporary = 0;
        const staging = changes.map(item => {
            const prefix = item.designator.match(/^[A-Za-z]+/)?.[0] ?? 'X';
            let designator;
            const occupied = new Set(a.currentRefs[pageKey(item)].map(ref => ref.toUpperCase()));
            const targets = grouped.get(pageKey(item)).map(change => change.designator.toUpperCase());
            do { designator = `${prefix}ZZ${temporary++}`; } while (occupied.has(designator.toUpperCase()) || targets.includes(designator.toUpperCase()));
            return {where:whereFor(item), designator};
        });
        const attemptedRenames = new Set();
        const attemptedMoves = new Set();
        try {
            for (const [index, item] of staging.entries()) {
                attemptedRenames.add(index);
                check(await eda.sch_SourcePrimitiveComponent.update({...item.where, designator:item.designator}));
            }
            for (const [index, item] of moves.entries()) {
                attemptedMoves.add(index);
                const fields = Object.fromEntries(pose.filter(key => key in item).map(key => [key, item[key]]));
                check(await eda.sch_SourcePrimitiveComponent.update({...whereFor(item), ...fields}));
            }
            for (const item of changes) {
                check(await eda.sch_SourcePrimitiveComponent.update({...whereFor(item), designator:item.designator}));
            }
            const persisted = check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
            for (const item of changes) {
                if (!matches(await getCurrent(item), item, ['designator'])) throw Error(`新位号回读不一致: ${item.identity}`);
            }
            for (const item of moves) {
                if (!matches(await getCurrent(item), item, pose)) throw Error(`新布局回读不一致: ${item.identity}`);
            }
            return {applied:changes.length, moved:moves.length, persisted};
        } catch (error) {
            const failures = [];
            const restore = async (where, fields) => {
                try { check(await eda.sch_SourcePrimitiveComponent.update({...where, ...fields})); }
                catch (rollbackError) { failures.push({primitiveId:where.primitiveId, error:String(rollbackError)}); }
            };
            // Free final designators before restoring originals, including swaps.
            for (const index of attemptedRenames) {
                const item = changes[index];
                const current = await getCurrent(item).catch(() => undefined);
                if (!current) {
                    failures.push({primitiveId:item.primitiveId, error:'回滚前无法确认器件身份'});
                    continue;
                }
                if (current.designator !== originals[index].designator && current.designator !== staging[index].designator) {
                    await restore(staging[index].where, {designator:staging[index].designator});
                }
            }
            for (const index of attemptedRenames) {
                const {where, designator} = originals[index];
                const current = await getCurrent(changes[index]).catch(() => undefined);
                if (current && current.designator !== designator) await restore(where, {designator});
            }
            for (const index of attemptedMoves) {
                const {where, ...fields} = originalMoves[index];
                const current = await getCurrent(moves[index]).catch(() => undefined);
                if (!current) failures.push({primitiveId:where.primitiveId, error:'回滚前无法确认器件身份'});
                else if (!matches(current, fields, pose)) await restore(where, fields);
            }
            try {
                check(await eda.sch_SourceDocument.waitForPersistReady({projectId:a.projectId}));
                for (const index of attemptedRenames) {
                    if (!matches(await getCurrent(changes[index]), originals[index], ['designator'])) {
                        failures.push({primitiveId:changes[index].primitiveId, error:'回滚位号回读不一致'});
                    }
                }
                for (const index of attemptedMoves) {
                    if (!matches(await getCurrent(moves[index]), originalMoves[index], pose)) {
                        failures.push({primitiveId:moves[index].primitiveId, error:'回滚布局回读不一致'});
                    }
                }
            } catch (rollbackError) {
                failures.push({error:String(rollbackError)});
            }
            if (failures.length) throw Error(JSON.stringify({message:String(error), rollbackFailures:failures}));
            throw error;
        }
    }
    case 'render': {
        await readyCanvas();
        const result = check(await eda.sch_Document.renderRegion({...identity, region:a.region,
            format:a.format ?? 'svg', ...(a.width == null ? {} : {width:a.width})}));
        const reader = new FileReader();
        const data = await new Promise((resolve, reject) => {
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(result);
        });
        return {name:result.name, mime:result.type, data:data.split(',',2)[1] ?? ''};
    }
    default:
        throw Error('unsupported adapter action: ' + a.action);
}
