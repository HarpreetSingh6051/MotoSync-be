import {
  IsOptional,
  IsEmail,
  IsString,
  Length,
  MaxLength,
  MinLength,
} from "class-validator";
import { Transform } from "class-transformer";
import { ApiProperty } from "@nestjs/swagger";

export class LoginDto {
  @ApiProperty()
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email: string;
  @ApiProperty({ format: "password" })
  @IsString()
  @Length(1, 128)
  password: string;
}
export class RegisterDto extends LoginDto {
  @MinLength(10) password: string;
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @Length(1, 80)
  name: string;
}
export class RefreshDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @Length(43, 43)
  refreshToken?: string;
}

export class RiderIdentityDto {
  @ApiProperty({ format: "uuid" }) id: string;
  @ApiProperty() name: string;
  @ApiProperty({ nullable: true, type: String }) email: string | null;
  @ApiProperty() isGuest: boolean;
}
export class RiderGrantDto {
  @ApiProperty() accessToken: string;
  @ApiProperty({
    required: false,
    description: "Native only. Web clients receive an HttpOnly cookie.",
  })
  refreshToken?: string;
  @ApiProperty({ type: RiderIdentityDto }) user: RiderIdentityDto;
}
