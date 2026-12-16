CREATE TABLE renewal_delivery_items (
    owner_key TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    topic TEXT NOT NULL CHECK(topic IN ('brief','saved','review')),
    item_key TEXT NOT NULL,
    slot TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('started','sent','uncertain')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_key,endpoint,topic,item_key)
) STRICT, WITHOUT ROWID;
