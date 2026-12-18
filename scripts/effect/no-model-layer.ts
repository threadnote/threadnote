import {Layer} from 'effect';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {ResourceStore} from '@threadnote/store/resource-store';

/** For a measurement whose home has no selected model: a recall there ends before it uses one of these services. */
export const ScriptNoModelLayer = Layer.mergeAll(
  Layer.mock(LocalModelCatalog, {}),
  Layer.mock(LocalModelRuntime, {}),
  Layer.mock(LocalModelStore, {path: () => ''}),
  Layer.mock(ResourceStore, {}),
);
