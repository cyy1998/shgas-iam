import { customType } from "drizzle-orm/pg-core";

export const byteOrderedText = customType<{ data: string }>({
  dataType: () => 'text COLLATE "C"',
});

export const byteOrderedVarchar = customType<{ data: string; config: { length: number }; configRequired: true }>({
  dataType: (config) => `varchar(${config.length}) COLLATE "C"`,
});
