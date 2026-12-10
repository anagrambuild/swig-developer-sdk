import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const defaultAppOrigin = 'http://127.0.0.1:4175';
export const appOriginSchema = z
  .string()
  .refine((value) => {
    return (
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/?$/.test(value) &&
      URL.canParse(value) &&
      new URL(value).port !== '0'
    );
  }, 'Use an HTTP origin on localhost or 127.0.0.1 with a valid port and no path.')
  .transform((value) => new URL(value).origin);

const projectSettingsSchema = z.object({
  projectId: z.string(),
  policyId: z.string(),
  walletTemplateId: z.string(),
  programId: z.string(),
  appOrigin: appOriginSchema.default(defaultAppOrigin),
  roleTemplateIds: z.array(z.string()).min(4).max(5).optional(),
});

type ProjectSettings = z.infer<typeof projectSettingsSchema>;

export async function readProjectSettings(
  directory: string,
): Promise<ProjectSettings | null> {
  try {
    return projectSettingsSchema.parse(
      JSON.parse(await readFile(`${directory}/project.json`, 'utf8')),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return null;
    throw error;
  }
}
