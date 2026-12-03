import axios from "axios";
import SparkMD5 from "spark-md5";
import backgroundService from "./background.service.js";

const classificationTagPrefix = "DeClassIFY:";
const automaticTagType = 1;
const maxSaveAttempts = 3;

function readClassificationTag({ tag, type }) {
  // Legacy category:value tags have no provenance, even when their values match our rules.
  if (type !== automaticTagType || !tag.startsWith(classificationTagPrefix)) return null;

  const separator = tag.indexOf(":", classificationTagPrefix.length);
  if (separator <= classificationTagPrefix.length || separator === tag.length - 1) return null;

  try {
    return {
      name: decodeURIComponent(tag.slice(classificationTagPrefix.length, separator)),
      result: tag.slice(separator + 1),
    };
  } catch {
    return null;
  }
}

class ZoteroService {
  readClassificationResults(tags) {
    return tags.map(readClassificationTag).filter(Boolean);
  }

  async saveResults(apiKey, userId, itemKey, results) {
    const classifications = new Set(results.map(({ name, result }) => {
      const category = name.replaceAll("%", "%25").replaceAll(":", "%3A");
      return `${classificationTagPrefix}${category}:${result || "None"}`;
    }));

    for (let attempt = 1; attempt <= maxSaveAttempts; attempt++) {
      const item = await this.getItem(apiKey, userId, itemKey);
      const currentTags = item.data.tags ?? [];
      const otherTags = currentTags.filter((tag) => !readClassificationTag(tag));
      const otherTagNames = new Set(otherTags.map(({ tag }) => tag));
      const managedTags = Array.from(classifications, (tag) => ({ tag, type: automaticTagType }))
        .filter(({ tag }) => !otherTagNames.has(tag));
      const currentManaged = currentTags.filter((tag) => readClassificationTag(tag));
      if (currentManaged.length === managedTags.length &&
          managedTags.every(({ tag }) => currentManaged.some((current) => current.tag === tag))) {
        return;
      }

      try {
        return await axios.patch(
          `https://api.zotero.org/users/${userId}/items/${itemKey}`,
          { tags: [...otherTags, ...managedTags] },
          {
            headers: {
              "Zotero-API-Key": apiKey,
              "Zotero-API-Version": "3",
              "Content-Type": "application/json",
              "If-Unmodified-Since-Version": item.version,
            },
          }
        );
      } catch (error) {
        if (error.response?.status !== 412 || attempt === maxSaveAttempts) throw error;
      }
    }
  }

  async saveToZotero(apiKey, userId, document, articleTitle, results, parentItemKey = false) {
    const { bytes, filename } = document;
    const hash = SparkMD5.ArrayBuffer.hash(bytes.buffer);
    const { itemKey } = await backgroundService.reserveZoteroImport(userId, parentItemKey, hash);

    let item;
    try {
      item = await this.getItem(apiKey, userId, itemKey);
    } catch (error) {
      if (error.response?.status !== 404) throw error;
      item = await this._createItem(apiKey, userId, {
        key: itemKey,
        version: 0,
        itemType: "attachment",
        parentItem: parentItemKey,
        linkMode: "imported_file",
        title: articleTitle || filename,
        contentType: "application/pdf",
        filename,
      });
    }

    if (item.data.itemType !== "attachment" || item.data.linkMode !== "imported_file" ||
        (item.data.parentItem || false) !== parentItemKey || item.data.deleted) {
      throw new Error("The Zotero item reserved for this import is no longer an available attachment.");
    }
    if (item.data.md5 && item.data.md5 !== hash) {
      throw new Error("The Zotero attachment already contains a different file.");
    }

    if (item.data.md5 !== hash) {
      try {
        const upload = await backgroundService.resumeZoteroUpload(apiKey, userId, itemKey);
        if (!upload.registered) {
          const params = this._buildUploadParams(hash, item.data.filename || filename, bytes.byteLength);
          const authorization = await this._requestUploadLink(apiKey, userId, itemKey, params);
          if (!authorization.exists) {
            await backgroundService.sendUploadToBackground(apiKey, userId, authorization, bytes, itemKey);
          }
        }
      } catch (error) {
        const status = error.response?.status ?? error.status;
        if (status !== 412) throw error;
        const currentItem = await this.getItem(apiKey, userId, itemKey);
        if (currentItem.data.md5 !== hash) throw error;
      }
    }

    await this.saveResults(apiKey, userId, itemKey, results);
    return { item: item.data, readerLink: item.links.alternate.href + "/reader" };
  }

  async getTags(apiKey, userId, itemKey) {
    return axios.get(`https://api.zotero.org/users/${userId}/items/${itemKey}/tags?v=3`, {
      headers: {
        "Zotero-API-Key": apiKey,
        "Content-Type": "application/json",
      },
    }).then(res => res.data);
  }

  async getItem(apiKey, userId, itemKey) {
    return axios.get(`https://api.zotero.org/users/${userId}/items/${itemKey}?v=3`, {
      headers: {
        "Zotero-API-Key": apiKey,
        "Content-Type": "application/json",
      },
    }).then(res => res.data);
  }

  async _createItem(apiKey, userId, metadata) {
    const { data } = await axios.post(
      `https://api.zotero.org/users/${userId}/items`,
      [metadata],
      {
        headers: {
          "Zotero-API-Key": apiKey,
          "Zotero-API-Version": "3",
          "Content-Type": "application/json",
        },
      }
    );
    const item = data.successful?.[0];
    if (item?.key === metadata.key) return item;

    const failure = data.failed?.[0];
    if (data.unchanged?.[0] === metadata.key || failure?.code === 412) {
      return this.getItem(apiKey, userId, metadata.key);
    }
    throw new Error(failure?.message || "Zotero did not confirm the reserved attachment.");
  }

  _buildUploadParams(hash, filename, fileSize) {
    return new URLSearchParams({
      md5: hash,
      filename,
      filesize: String(fileSize),
      mtime: String(Date.now()),
    });
  }

  async _requestUploadLink(apiKey, userId, itemKey, formParams) {
    const res = await axios.post(
      `https://api.zotero.org/users/${userId}/items/${itemKey}/file`,
      formParams.toString(),
      {
        headers: {
          "Zotero-API-Key": apiKey,
          "Zotero-API-Version": "3",
          "If-None-Match": "*",
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    )
    return res.data;
  }
};


const zoteroService = new ZoteroService();
export default zoteroService;
