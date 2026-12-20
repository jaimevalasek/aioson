'use strict';

/** What a value read from someone's JSON is, before anything trusts its shape. */

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';

module.exports = { isObject, isText };
